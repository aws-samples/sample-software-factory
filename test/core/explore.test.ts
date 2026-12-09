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

let clock: FakeClock;
let github: FakeGitHub;
let runner: FakeRunner;
let ledger: FakeLedger;
let core: FactoryCore;
let exploreRunId: string;

beforeEach(async () => {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  github = new FakeGitHub(clock);
  runner = new FakeRunner();
  ledger = new FakeLedger();
  core = createFactoryCore({ github, runner, ledger, clock });
  github.addCollaborator(REPO, COLLABORATOR);

  github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR, at: clock.now() });
  clock.advance(30_000);
  await core.poll();
  exploreRunId = runner.started[0]!.runId;
});

describe("explore finds an easy call", () => {
  beforeEach(async () => {
    runner.reportExplore(exploreRunId, { findings: "The widget's null check is inverted in widget.ts.", next: "implement" });
    clock.advance(60_000);
    await core.runFinished({ runId: exploreRunId });
  });

  it("comments its findings on the Ticket and hands off to an implement Run", async () => {
    expect(github.ticketComments(REPO, 42)).toEqual([expect.stringContaining("The widget's null check is inverted")]);
    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]).toMatchObject({ repo: REPO, ticket: 42, task: "implement", branch: "agent/42" });
  });

  it("passes its findings to the implement Run, so implement starts from what explore learned", async () => {
    expect(runner.started[1]!.triggers).toEqual([expect.objectContaining({ task: "implement", exploreFindings: "The widget's null check is inverted in widget.ts." })]);
  });

  it("never pushes, opens a PR or labels the Ticket", async () => {
    expect(github.pushes).toEqual([]);
    expect(github.pullRequests).toEqual([]);
    expect(github.ticketLabels(REPO, 42)).toEqual([]);
    expect(runner.terminated).toEqual([exploreRunId]);
  });

  it("records the explore Run as handed off", async () => {
    expect(ledger.outcomes).toEqual([
      expect.objectContaining({ runId: exploreRunId, ticket: 42, task: "explore", outcome: "handed-off" }),
    ]);
  });

  it("starts only one implement Run when overlapping polls see the original Ticket again", async () => {
    await core.poll();
    expect(runner.started).toHaveLength(2);
  });
});

describe("explore finds a Ticket that needs a human", () => {
  beforeEach(async () => {
    runner.reportExplore(exploreRunId, {
      findings: "The widget behaves as documented.",
      next: "escalate",
      reason: "This is a feature request, not a bug.",
    });
    clock.advance(60_000);
    await core.runFinished({ runId: exploreRunId });
  });

  it("escalates: labels the Ticket ready-for-human with one comment carrying its findings and reason", async () => {
    expect(github.ticketLabels(REPO, 42)).toEqual(["ready-for-human"]);
    const comments = github.ticketComments(REPO, 42);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("The widget behaves as documented.");
    expect(comments[0]).toContain("This is a feature request, not a bug.");
  });

  it("starts no further Run, never pushes or opens a PR, and releases the Claim", async () => {
    await core.poll();
    expect(runner.started).toHaveLength(1);
    expect(github.pushes).toEqual([]);
    expect(github.pullRequests).toEqual([]);
    expect(ledger.releasedClaims).toEqual([{ repo: REPO, ticket: 42 }]);
    expect(ledger.outcomes).toEqual([
      expect.objectContaining({ runId: exploreRunId, task: "explore", outcome: "escalated" }),
    ]);
  });
});

describe("explore under the global concurrency cap", () => {
  async function exploreWithCapOfOne() {
    const clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    const github = new FakeGitHub(clock);
    const runner = new FakeRunner();
    const core = createFactoryCore({ github, runner, ledger: new FakeLedger(), clock }, { maxConcurrentRuns: 1 });
    github.addCollaborator(REPO, COLLABORATOR);
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll();
    return { clock, github, runner, core, exploreRunId: runner.started[0]!.runId };
  }

  it("starts the implement Handoff in the slot explore frees", async () => {
    const { runner, core, exploreRunId } = await exploreWithCapOfOne();
    runner.reportExplore(exploreRunId, { findings: "Easy.", next: "implement" });

    await core.runFinished({ runId: exploreRunId });

    expect(runner.started.map((s) => s.task)).toEqual(["explore", "implement"]);
  });

  it("frees the slot when explore escalates, so another Ticket's Run can start", async () => {
    const { clock, github, runner, core, exploreRunId } = await exploreWithCapOfOne();
    github.fileTicket({ repo: REPO, number: 43, title: "Another", author: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll(); // queued behind #42's explore
    runner.reportExplore(exploreRunId, { findings: "Unclear.", next: "escalate", reason: "unclear" });

    await core.runFinished({ runId: exploreRunId });

    expect(runner.started.map((s) => [s.ticket, s.task])).toEqual([
      [42, "explore"],
      [43, "explore"],
    ]);
  });
});
