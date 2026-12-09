// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Every Run has one Ledger record: Ticket, Task, repo, outcome, PR link and timing (#14).
// Observed through the Ledger port only, as an operator reading the Ledger would see it.
import { beforeEach, describe, expect, it } from "vitest";
import { createFactoryCore, defineTargetRepos, type FactoryCore } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const T0 = new Date("2026-12-01T12:00:00Z");

let clock: FakeClock;
let github: FakeGitHub;
let runner: FakeRunner;
let ledger: FakeLedger;
let core: FactoryCore;

function setUp(options: { autonomous?: boolean; maxRunsPerTicket?: number; maxConcurrentRuns?: number } = {}) {
  clock = new FakeClock(T0);
  github = new FakeGitHub(clock);
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-1" });
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  const targets = defineTargetRepos([{ repo: REPO, autonomous: options.autonomous ?? true }]);
  core = createFactoryCore(
    { github, runner, ledger, clock },
    { targets, ...(options.maxRunsPerTicket ? { maxRunsPerTicket: options.maxRunsPerTicket } : {}), ...(options.maxConcurrentRuns ? { maxConcurrentRuns: options.maxConcurrentRuns } : {}) },
  );
}

function latest(ticket: number) {
  const start = runner.started.filter((s) => s.ticket === ticket).at(-1);
  if (!start) throw new Error(`no Run for Ticket ${ticket}`);
  return start;
}

/** Each Run takes a minute, so its timing is visible in the record. */
async function finishLatest(ticket: number) {
  const run = latest(ticket);
  clock.advance(60_000);
  await core.runFinished({ runId: run.runId });
  return run;
}

function labelForImplement(ticket: number) {
  github.label({ repo: REPO, ticket, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
}

describe("the Ledger record of each Run", () => {
  beforeEach(() => setUp());

  it("records Ticket, Task, repo, outcome, PR link and timing for every Run of a Ticket's whole chain", async () => {
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR, at: clock.now() });
    await core.poll();
    runner.reportExplore(latest(42).runId, { findings: "An easy fix.", next: "implement" });
    await finishLatest(42); // explore
    const implement = await finishLatest(42);
    github.defineCommit({ repo: REPO, sha: runner.commitFor(implement.runId), files: { "src/widget.ts": "fixed" } });
    await finishLatest(42); // verify
    await finishLatest(42); // review, merged
    const pr = github.pullRequests[0]!;

    const records = await Promise.all(runner.started.map((s) => ledger.getLedgerRecord(s.runId)));

    expect(records.map((r) => [r?.task, r?.outcome, r?.prUrl])).toEqual([
      ["explore", "handed-off", undefined], // explore opens no PR
      ["implement", "pr-opened", pr.url],
      ["verify", "verify-passed", pr.url],
      ["review", "merged", pr.url],
    ]);
    for (const record of records) {
      expect(record).toMatchObject({ repo: REPO, ticket: 42, durationMs: 60_000 });
      expect(record!.finishedAt!.getTime() - record!.startedAt.getTime()).toBe(60_000);
    }
  });

  it("links the PR for a rework Run started by a failing Verify, and the Verify after it", async () => {
    labelForImplement(42);
    await core.poll();
    await finishLatest(42); // implement
    const verify = latest(42);
    runner.failChecks(verify.runId, "1 test failed");
    await finishLatest(42); // verify fails: rework
    await finishLatest(42); // rework updates the PR: verify again
    const pr = github.pullRequests[0]!;

    const records = await Promise.all(runner.started.map((s) => ledger.getLedgerRecord(s.runId)));

    expect(records.map((r) => [r?.task, r?.outcome, r?.prUrl])).toEqual([
      ["implement", "pr-opened", pr.url],
      ["verify", "verify-failed", pr.url],
      ["rework", "pr-updated", pr.url],
      ["verify", undefined, undefined], // still running: its outcome, PR link and finish time come when it ends
    ]);
    expect(records[3]).not.toHaveProperty("finishedAt");
  });

  it("records a failed Run with its PR link and timing", async () => {
    labelForImplement(42);
    await core.poll();
    await finishLatest(42); // implement: verify starts
    const verify = latest(42);
    clock.advance(90_000);

    await core.runFailed({ runId: verify.runId });

    expect(await ledger.getLedgerRecord(verify.runId)).toMatchObject({
      repo: REPO,
      ticket: 42,
      task: "verify",
      outcome: "failed",
      prUrl: github.pullRequests[0]!.url,
      durationMs: 90_000,
    });
  });

  it("records a Run the sweep reclaimed as a stuck Run", async () => {
    labelForImplement(42);
    await core.poll();
    const run = latest(42);
    clock.advance(10 * 60_000);

    await core.sweep();

    expect(await ledger.getLedgerRecord(run.runId)).toMatchObject({ task: "implement", outcome: "heartbeat-lost", durationMs: 10 * 60_000 });
  });

  it("keeps the first outcome when a late callback reports the same Run again", async () => {
    labelForImplement(42);
    await core.poll();
    const run = await finishLatest(42); // pr-opened, and Verify started

    clock.advance(60_000);
    await core.runFailed({ runId: run.runId }); // e.g. the workflow failed after the core's work was done

    expect(await ledger.getLedgerRecord(run.runId)).toMatchObject({ outcome: "pr-opened", durationMs: 60_000 });
  });
});

describe("the Ledger record of a Run that never got a Runner", () => {
  it("records an escalated Run, which never started", async () => {
    setUp({ maxRunsPerTicket: 1 });
    labelForImplement(42);
    await core.poll();
    await finishLatest(42); // implement: its Verify Handoff is Run 2, over the cap

    const escalated = ledger.outcomes.find((o) => o.outcome === "escalated")!;
    const verify = await ledger.getLedgerRecord(escalated.runId);

    expect(runner.started).toHaveLength(1);
    expect(verify).toMatchObject({ ticket: 42, task: "verify", outcome: "escalated", prUrl: github.pullRequests[0]!.url, durationMs: 0 });
  });
});
