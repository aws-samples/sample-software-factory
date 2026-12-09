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

beforeEach(() => {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  github = new FakeGitHub();
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1 });
  github.addCollaborator(REPO, COLLABORATOR);
});

function labelForImplement(ticket: number): void {
  github.label({ repo: REPO, ticket, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
}

describe("a Run that fails before it finishes (the workflow's failure path)", () => {
  beforeEach(() => {
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    labelForImplement(42);
  });

  it("terminates the Runner, records the failure and releases the Claim and slot, writing nothing to GitHub", async () => {
    await core.poll();
    const run = runner.started[0]!;

    await core.runFailed({ runId: run.runId });

    expect(runner.terminated).toEqual([run.runId]);
    expect(ledger.outcomes).toEqual([expect.objectContaining({ runId: run.runId, ticket: 42, task: "implement", outcome: "failed" })]);
    expect(ledger.releasedClaims).toEqual([{ repo: REPO, ticket: 42 }]);
    expect(ledger.releasedSlots).toEqual([run.runId]);
    expect(github.pushes).toEqual([]);
    expect(github.pullRequests).toEqual([]);
    expect(github.ticketComments(REPO, 42)).toEqual([]);
  });

  it("starts one follow-up Run for Triggers coalesced during the failed Run", async () => {
    await core.poll();
    const failed = runner.started[0]!;
    clock.advance(10_000);
    labelForImplement(42);
    await core.poll();

    await core.runFailed({ runId: failed.runId });

    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]).toMatchObject({ ticket: 42, task: "implement" });
    expect(runner.started[1]!.triggers.every((t) => t.retry === undefined)).toBe(true); // the newer Triggers, not a retry
  });

  it("hands the freed slot to a queued Run", async () => {
    github.fileTicket({ repo: REPO, number: 43, title: "Another", author: COLLABORATOR });
    labelForImplement(43);
    await core.poll();
    expect(runner.started.map((s) => s.ticket)).toEqual([42]); // 43 is queued behind the cap of 1

    await core.runFailed({ runId: runner.started[0]!.runId });

    expect(runner.started.map((s) => s.ticket)).toEqual([42, 43]);
  });

  it("is harmless after the Run already finished and its Ticket moved on", async () => {
    await core.poll();
    const run = runner.started[0]!;
    await core.runFinished({ runId: run.runId }); // released, and handed off to Verify
    const startedBefore = runner.started.length;
    const releasedBefore = ledger.releasedClaims.length;

    await core.runFailed({ runId: run.runId }); // e.g. the workflow failed after the core's work was done

    expect(runner.started).toHaveLength(startedBefore);
    expect(ledger.releasedClaims).toHaveLength(releasedBefore); // never releases the Verify Run's Claim
  });

  it("rejects an unknown Run", async () => {
    await expect(core.runFailed({ runId: "no-such-run" })).rejects.toThrow(/unknown Run/);
  });
});

// #33: a Run that ends failed or heartbeat-lost is retried on the same Triggers, a few times, and then escalated, so
// its Ticket is never left with a Task label and nothing running.
describe("retrying a Run that failed or was lost (#33)", () => {
  const RETRIES = 2;

  beforeEach(() => {
    core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1, maxRunRetries: RETRIES });
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
    labelForImplement(42);
  });

  const latest = () => runner.started.at(-1)!;
  async function failLatest(): Promise<void> {
    clock.advance(60_000);
    await core.runFailed({ runId: latest().runId });
  }

  it("starts a new Run of the same Task for the Ticket, writing nothing to GitHub", async () => {
    await core.poll();
    const failed = latest();

    await failLatest();

    expect(runner.started).toHaveLength(2);
    const retry = latest();
    expect(retry).toMatchObject({ ticket: 42, task: "implement" });
    expect(retry.runId).not.toBe(failed.runId);
    expect(retry.triggers).toEqual([expect.objectContaining({ id: `retry:${failed.runId}`, task: "implement", retry: 1 })]);
    expect(retry.triggers[0]!.resetsRunCount).toBeUndefined(); // a retry never resets the Run count
    expect(github.ticketComments(REPO, 42)).toEqual([]);
    expect(github.ticketLabels(REPO, 42)).not.toContain("ready-for-human");
  });

  it("carries what the failed Run's Triggers asked for into the retry", async () => {
    await core.poll();
    await core.runFinished({ runId: latest().runId }); // implement opens the PR; Verify starts
    const verify = latest();
    runner.failChecks(verify.runId, "2 tests failed");
    await core.runFinished({ runId: verify.runId }); // rework Handoff, with the failing summary
    const rework = latest();
    expect(rework.task).toBe("rework");

    await failLatest();

    const retry = latest();
    expect(retry).toMatchObject({ task: "rework" });
    expect(retry.triggers[0]).toMatchObject({ retry: 1, pr: rework.triggers.at(-1)!.pr, headSha: rework.triggers.at(-1)!.headSha, reason: "2 tests failed" });
  });

  it("goes on as usual once a retry finishes", async () => {
    await core.poll();
    await failLatest();

    await core.runFinished({ runId: latest().runId });

    expect(github.pullRequests).toHaveLength(1);
    expect(latest()).toMatchObject({ task: "verify" });
    expect(latest().triggers.every((t) => t.retry === undefined)).toBe(true); // the Handoff is fresh: its own retries
  });

  it(`retries ${RETRIES} times, then escalates the Ticket with ready-for-human and one comment`, async () => {
    await core.poll();
    for (let i = 0; i <= RETRIES; i++) await failLatest();

    expect(runner.started.map((s) => s.task)).toEqual(["implement", "implement", "implement"]);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    const comments = github.ticketComments(REPO, 42);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("implement Run failed 3 times");
    expect(comments[0]).toContain("`ready-for-human`");
    expect(comments[0]).toContain("agent:implement");
    expect(ledger.outcomes.map((o) => o.outcome)).toEqual(["failed", "failed", "failed", "escalated"]);
    expect(ledger.releasedClaims).toHaveLength(ledger.claims.length);
    expect(await ledger.listRunning()).toEqual([]);
    expect(await ledger.listQueued()).toEqual([]);
  });

  it("counts retries in the Ledger, so a core restarted between failures still stops after the same number", async () => {
    await core.poll();
    for (let i = 0; i <= RETRIES; i++) {
      core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1, maxRunRetries: RETRIES }); // a new Lambda
      await failLatest();
    }

    expect(runner.started).toHaveLength(RETRIES + 1);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
  });

  it("retries a Run once however often its failure is reported", async () => {
    await core.poll();
    const failed = latest();
    await failLatest();

    await core.runFailed({ runId: failed.runId }); // the workflow repeats its failure step
    await core.sweep();

    expect(runner.started).toHaveLength(2);
    expect(ledger.claims).toHaveLength(2);
  });

  it("retries a Run the sweep reclaimed after it stopped heartbeating", async () => {
    await core.poll();
    const lost = latest();
    clock.advance(10 * 60_000);

    await core.sweep();

    expect(ledger.outcomes).toEqual([expect.objectContaining({ runId: lost.runId, outcome: "heartbeat-lost" })]);
    expect(runner.started).toHaveLength(2);
    expect(latest().triggers[0]).toMatchObject({ id: `retry:${lost.runId}`, retry: 1 });
  });

  it("doesn't retry stale Triggers when newer ones arrived during the failed Run: the follow-up Run acts on those", async () => {
    await core.poll();
    clock.advance(10_000);
    labelForImplement(42); // coalesced behind the Run that is about to fail
    await core.poll();

    await failLatest();

    expect(runner.started).toHaveLength(2);
    expect(latest().triggers.every((t) => t.retry === undefined)).toBe(true);
    await failLatest(); // the follow-up's own failure is retried, as a first retry
    expect(latest().triggers[0]).toMatchObject({ retry: 1 });
  });

  it("stops at the Run-count cap, even with retries left", async () => {
    core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1, maxRunRetries: RETRIES, maxRunsPerTicket: 2 });
    await core.poll();
    await failLatest();
    await failLatest();

    expect(runner.started).toHaveLength(2);
    expect(github.ticketComments(REPO, 42)).toEqual([expect.stringContaining("2 Runs, its cap per Ticket")]);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
  });

  it("is configurable: with no retries, the first failure escalates", async () => {
    core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1, maxRunRetries: 0 });
    await core.poll();
    await failLatest();

    expect(runner.started).toHaveLength(1);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(github.ticketComments(REPO, 42)).toEqual([expect.stringContaining("implement Run failed 1 time")]);
  });

  it("comes back with a Task label once escalated, with its retries counted afresh", async () => {
    await core.poll();
    for (let i = 0; i <= RETRIES; i++) await failLatest();
    clock.advance(60_000);
    labelForImplement(42);
    await core.poll();

    expect(runner.started).toHaveLength(RETRIES + 2);
    await failLatest();
    expect(latest().triggers[0]).toMatchObject({ retry: 1 });
  });
});
