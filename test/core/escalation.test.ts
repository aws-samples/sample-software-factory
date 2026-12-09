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
const MAX_RUNS = 6; // implement, verify, review, rework, verify, review: the second rework would be the seventh Run

let clock: FakeClock;
let github: FakeGitHub;
let runner: FakeRunner;
let ledger: FakeLedger;
let core: FactoryCore;

beforeEach(() => {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  github = new FakeGitHub(clock);
  github.addCollaborator(REPO, COLLABORATOR);
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  core = createFactoryCore({ github, runner, ledger, clock }, { maxRunsPerTicket: MAX_RUNS });
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" }); // every Verify passes
  github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
});

function labelForImplement(): void {
  github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
}

function latestStart() {
  return runner.started[runner.started.length - 1]!;
}

/** Finishes the latest Run; Verify passes, and every review asks for changes, so the loop never converges on its own. */
async function finishLatest(): Promise<void> {
  const run = latestStart();
  if (run.task === "review") runner.requestChanges(run.runId, ["Still wrong."]);
  clock.advance(60_000);
  await core.runFinished({ runId: run.runId });
}

/** Labels the Ticket and lets the never-converging loop run until it stops starting Runs. */
async function runUntilStopped(): Promise<void> {
  labelForImplement();
  await core.poll();
  for (let i = 0; i < 20; i++) {
    const before = runner.started.length;
    await finishLatest();
    if (runner.started.length === before) return;
  }
  throw new Error("the loop never stopped");
}

describe("the Run-count cap", () => {
  it("escalates instead of starting a Run beyond the cap, with ready-for-human and an explanatory comment", async () => {
    await runUntilStopped();

    expect(runner.started.map((s) => s.task)).toEqual(["implement", "verify", "review", "rework", "verify", "review"]);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    const comments = github.ticketComments(REPO, 42);
    expect(comments).toHaveLength(2); // the draft-PR status comment, then the Escalation
    expect(comments[1]).toContain(`${MAX_RUNS} Runs`);
    expect(comments[1]).toContain("ready-for-human");
    expect(ledger.outcomes.at(-1)).toMatchObject({ ticket: 42, task: "rework", outcome: "escalated" });
  });

  it("leaves the escalated Ticket unclaimed and holds no concurrency slot for it", async () => {
    await runUntilStopped();

    expect(ledger.releasedClaims).toHaveLength(ledger.claims.length);
    expect(await ledger.listRunning()).toEqual([]);
    expect(await ledger.listQueued()).toEqual([]);
  });
});

describe("an escalated Ticket", () => {
  beforeEach(async () => {
    await runUntilStopped();
    clock.advance(10 * 60_000); // later, past the poll window of everything above
  });

  it("starts a new Run when a collaborator labels it, and the Run count starts over", async () => {
    const before = runner.started.length;

    await runUntilStopped();

    // A full set of Runs again, not one Run over a cap that was merely nudged.
    expect(runner.started.slice(before).map((s) => s.task)).toEqual(["implement", "verify", "review", "rework", "verify", "review"]);
    expect(github.pullRequests).toHaveLength(1); // the new implement Run pushed onto the Ticket's existing PR
    expect(github.ticketComments(REPO, 42).filter((c) => c.includes("ready-for-human"))).toHaveLength(2);
  });

  it("starts no Run and posts no second Escalation when a collaborator comments on its PR", async () => {
    const before = runner.started.length;
    const comments = github.ticketComments(REPO, 42).length;
    const pr = github.pullRequests[0]!;

    for (let i = 0; i < 3; i++) {
      clock.advance(60_000);
      github.commentOnPullRequest({ repo: REPO, pr: pr.number, actor: COLLABORATOR, body: `Please fix it (${i}).`, at: clock.now() });
      await core.poll();
    }

    expect(runner.started).toHaveLength(before);
    expect(github.ticketComments(REPO, 42)).toHaveLength(comments); // the one Escalation comment stands
    expect(ledger.releasedClaims).toHaveLength(ledger.claims.length);
  });

  it("starts nothing when a collaborator only comments on it", async () => {
    const before = runner.started.length;

    github.comment({ repo: REPO, ticket: 42, actor: COLLABORATOR, body: "Any update? Please try again.", at: clock.now() });
    await core.poll();

    expect(runner.started).toHaveLength(before);
    expect(github.ticketComments(REPO, 42)).toHaveLength(3); // draft-PR status, Escalation, the collaborator's own; nothing more
  });
});
