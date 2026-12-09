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

describe("a collaborator labels a Ticket for implement", () => {
  let clock: FakeClock;
  let github: FakeGitHub;
  let runner: FakeRunner;
  let ledger: FakeLedger;
  let core: FactoryCore;

  beforeEach(() => {
    clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    github = new FakeGitHub();
    runner = new FakeRunner();
    ledger = new FakeLedger();
    core = createFactoryCore({ github, runner, ledger, clock });
    github.addCollaborator(REPO, COLLABORATOR);

    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    clock.advance(60_000);
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
  });

  it("claims the Ticket and starts an implement Run on agent/<ticket>", async () => {
    await core.poll();

    expect(ledger.claims).toEqual([{ repo: REPO, ticket: 42 }]);
    expect(runner.started).toHaveLength(1);
    expect(runner.started[0]).toMatchObject({ repo: REPO, ticket: 42, task: "implement", branch: "agent/42" });
  });

  it("pushes the Run's commit, opens a draft PR and posts one status comment when the Run finishes", async () => {
    await core.poll();
    const run = runner.started[0]!;
    const commit = runner.commitFor(run.runId);

    await core.runFinished({ runId: run.runId });

    expect(github.branchHead(REPO, "agent/42")).toBe(commit);
    expect(github.pushes).toEqual([
      { repo: REPO, branch: "agent/42", headSha: commit, fastForwardOnly: true, accepted: true },
    ]);

    expect(github.pullRequests).toHaveLength(1);
    const pr = github.pullRequests[0]!;
    expect(pr).toMatchObject({ repo: REPO, head: "agent/42", base: "main", draft: true });

    expect(github.ticketComments(REPO, 42)).toHaveLength(1);
    expect(github.ticketComments(REPO, 42)[0]).toContain(pr.url);

    expect(runner.terminated).toEqual([run.runId]);
    expect(ledger.releasedClaims[0]).toEqual({ repo: REPO, ticket: 42 }); // later records belong to the Verify Handoff
    expect(ledger.outcomes[0]).toEqual(
      expect.objectContaining({ runId: run.runId, repo: REPO, ticket: 42, task: "implement", outcome: "pr-opened", prUrl: pr.url }),
    );
  });

  it("produces exactly one Run when two overlapping polls observe the same label event", async () => {
    await core.poll();
    clock.advance(30_000);
    await core.poll();

    expect(runner.started).toHaveLength(1);
  });

  it("produces exactly one Run when the same event is seen again after the first Run finished", async () => {
    await core.poll();
    await core.runFinished({ runId: runner.started[0]!.runId });
    clock.advance(30_000);
    await core.poll();

    expect(runner.started.filter((s) => s.task === "implement")).toHaveLength(1); // the other Run is the review Handoff
  });
});
