// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { beforeEach, describe, expect, it } from "vitest";
import { createFactoryCore, type FactoryCore } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const HUMAN_COMMIT = "human-commit-1";

describe("the Ticket's branch moves while a Run is working on it", () => {
  let clock: FakeClock;
  let github: FakeGitHub;
  let runner: FakeRunner;
  let ledger: FakeLedger;
  let core: FactoryCore;

  beforeEach(async () => {
    clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    github = new FakeGitHub();
    github.addCollaborator(REPO, COLLABORATOR);
    runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
    ledger = new FakeLedger();
    core = createFactoryCore({ github, runner, ledger, clock });

    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll();

    // While the implement Run works, a human pushes to the Ticket's branch.
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: HUMAN_COMMIT });
    clock.advance(60_000);
  });

  it("ends the Run as a Stale Run rather than a failure, keeping the human's commit", async () => {
    const staleRun = runner.started[0]!;

    await expect(core.runFinished({ runId: staleRun.runId })).resolves.toBeUndefined();

    expect(github.pushes[0]).toMatchObject({ branch: "agent/42", headSha: runner.commitFor(staleRun.runId), accepted: false });
    expect(github.branchHead(REPO, "agent/42")).toBe(HUMAN_COMMIT);
    expect(github.pullRequests).toEqual([]);
    expect(runner.terminated).toContain(staleRun.runId);
    expect(ledger.outcomes[0]).toMatchObject({ runId: staleRun.runId, ticket: 42, task: "implement", outcome: "stale" });
  });

  it("keeps the stale Run's bundle and starts a rework Run on the same branch that references it", async () => {
    const staleRun = runner.started[0]!;
    await core.runFinished({ runId: staleRun.runId });

    const staleBundle = ledger.outcomes[0]!.bundle;
    expect(staleBundle).toMatchObject({ headSha: runner.commitFor(staleRun.runId) });

    expect(runner.started).toHaveLength(2);
    const rework = runner.started[1]!;
    expect(rework).toMatchObject({ repo: REPO, ticket: 42, task: "rework", branch: "agent/42" });
    expect(rework.triggers).toEqual([expect.objectContaining({ task: "rework", staleRun: { runId: staleRun.runId, bundle: staleBundle } })]);
  });

  it("pushes the rework Run as a fast-forward on top of the human's commit and opens the PR", async () => {
    await core.runFinished({ runId: runner.started[0]!.runId });
    const rework = runner.started[1]!;

    await core.runFinished({ runId: rework.runId });

    expect(github.branchHead(REPO, "agent/42")).toBe(runner.commitFor(rework.runId));
    expect(github.branchHistory(REPO, "agent/42")).toEqual([runner.commitFor(rework.runId), HUMAN_COMMIT]);
    expect(github.pullRequests).toEqual([expect.objectContaining({ head: "agent/42", base: "main" })]);
    expect(ledger.outcomes.map((o) => o.outcome).slice(0, 2)).toEqual(["stale", "pr-opened"]); // then the PR head's Verify
  });

  it("never force-pushes, even when the rework Run goes stale too", async () => {
    await core.runFinished({ runId: runner.started[0]!.runId });
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: "human-commit-2" });
    const firstRework = runner.started[1]!;
    await core.runFinished({ runId: firstRework.runId });

    expect(github.pushes.every((p) => p.fastForwardOnly)).toBe(true);
    expect(github.branchHistory(REPO, "agent/42")).toEqual(["human-commit-2", HUMAN_COMMIT]);

    const secondRework = runner.started[2]!;
    expect(secondRework).toMatchObject({ task: "rework", branch: "agent/42" });
    expect(secondRework.triggers[0]!.staleRun).toEqual({ runId: firstRework.runId, bundle: ledger.outcomes[1]!.bundle });
  });

});

describe("Stale Runs and the Run-count cap", () => {
  it("count toward it: a Ticket whose Runs keep going stale is escalated, not reworked forever", async () => {
    const clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    const github = new FakeGitHub(clock);
    github.addCollaborator(REPO, COLLABORATOR);
    const runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
    const ledger = new FakeLedger();
    const core = createFactoryCore({ github, runner, ledger, clock }, { maxRunsPerTicket: 2 });

    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll();

    // Run 1 (implement) and Run 2 (its rework) both go stale because a human keeps pushing.
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: "human-commit-1" });
    await core.runFinished({ runId: runner.started[0]!.runId });
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: "human-commit-2" });
    await core.runFinished({ runId: runner.started[1]!.runId });

    // The third Run would exceed the cap of 2, so the factory escalates instead of starting it.
    expect(runner.started.map((s) => s.task)).toEqual(["implement", "rework"]);
    expect(ledger.outcomes.map((o) => o.outcome)).toEqual(["stale", "stale", "escalated"]);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
  });
});

describe("Triggers that arrive during a Stale Run", () => {
  it("reach a follow-up Run first; the rework Handoff waits behind it", async () => {
    const clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    const github = new FakeGitHub();
    github.addCollaborator(REPO, COLLABORATOR);
    const runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
    const ledger = new FakeLedger();
    const core = createFactoryCore({ github, runner, ledger, clock });

    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll();
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: HUMAN_COMMIT });
    clock.advance(10_000);
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    await core.poll();

    await core.runFinished({ runId: runner.started[0]!.runId });

    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]!.triggers.map((t) => t.task)).toEqual(["implement"]);

    await core.runFinished({ runId: runner.started[1]!.runId });
    expect(runner.started.map((s) => s.task)).toContain("rework");
  });
});

describe("a Stale Run under the global concurrency cap", () => {
  it("frees its slot, so the rework Run it hands off to can start", async () => {
    const clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    const github = new FakeGitHub();
    github.addCollaborator(REPO, COLLABORATOR);
    const runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
    const ledger = new FakeLedger();
    const core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1 });

    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll();
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: HUMAN_COMMIT });
    clock.advance(60_000);

    await core.runFinished({ runId: runner.started[0]!.runId });

    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]).toMatchObject({ ticket: 42, task: "rework" });
  });
});
