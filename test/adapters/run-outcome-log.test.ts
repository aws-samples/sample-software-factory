// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { logRunOutcomes, RUN_OUTCOME_EVENT, type RunOutcomeLogEntry } from "../../src/adapters/run-outcome-log.js";
import type { RunOutcomeRecord, RunRecord } from "../../src/core/ports.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";

const T0 = new Date("2026-12-01T12:00:00Z");
const T1 = new Date("2026-12-01T12:01:30Z");

async function setUp() {
  const inner = new FakeLedger();
  const logged: RunOutcomeLogEntry[] = [];
  const ledger = logRunOutcomes(inner, (entry) => logged.push(entry));
  const claim = await ledger.claim({ id: "evt-1", repo: "factory-org/target", ticket: 42, task: "implement" }, T0);
  if (claim.outcome !== "claimed") throw new Error("expected a Claim");
  return { inner, ledger, logged, run: claim.run };
}

const outcome = (run: RunRecord, extra: Partial<RunOutcomeRecord> = {}): RunOutcomeRecord => ({
  runId: run.runId,
  repo: run.repo,
  ticket: run.ticket,
  task: run.task,
  outcome: "pr-opened",
  startedAt: run.startedAt,
  finishedAt: T1,
  ...extra,
});

describe("logging each Run's recorded outcome (the source of the outcome alarms)", () => {
  it("logs one structured entry when the Ledger records a Run's outcome", async () => {
    const { ledger, logged, run } = await setUp();

    expect(await ledger.recordOutcome(outcome(run, { prUrl: "https://github.com/factory-org/target/pull/7" }))).toBe(true);

    expect(logged).toEqual([
      {
        event: RUN_OUTCOME_EVENT,
        runId: run.runId,
        repo: "factory-org/target",
        ticket: 42,
        task: "implement",
        outcome: "pr-opened",
        prUrl: "https://github.com/factory-org/target/pull/7",
        startedAt: "2026-12-01T12:00:00.000Z",
        finishedAt: "2026-12-01T12:01:30.000Z",
        durationMs: 90_000,
      },
    ]);
  });

  it("adds how long the Run waited for its slot and for its Runner to start, when it got that far (#19)", async () => {
    const { ledger, logged, run } = await setUp();
    await ledger.acquireSlot(run.runId, 10, new Date("2026-12-01T12:00:20Z"));
    await ledger.heartbeat(run.runId, new Date("2026-12-01T12:00:25Z"));

    await ledger.recordOutcome(outcome(run));

    expect(logged[0]).toMatchObject({
      slotAcquiredAt: "2026-12-01T12:00:20.000Z",
      queueWaitMs: 20_000,
      runnerStartedAt: "2026-12-01T12:00:25.000Z",
      runnerStartMs: 5_000,
    });
  });

  it("logs nothing for an outcome the Ledger didn't record, so each Run counts once", async () => {
    const { ledger, logged, run } = await setUp();
    await ledger.recordOutcome(outcome(run));

    expect(await ledger.recordOutcome(outcome(run, { outcome: "failed" }))).toBe(false);

    expect(logged.map((e) => e.outcome)).toEqual(["pr-opened"]);
  });

  it("never logs a kept bundle's location", async () => {
    const { ledger, logged, run } = await setUp();
    await ledger.recordOutcome(outcome(run, { outcome: "stale", bundle: { location: "s3://bucket/runs/x/commits.bundle", headSha: "a".repeat(40) } }));

    expect(JSON.stringify(logged)).not.toContain("s3://");
  });

  it("passes every other Ledger call straight through", async () => {
    const { inner, ledger, run } = await setUp();

    expect(await ledger.acquireSlot(run.runId, 1, T0)).toBe("acquired");
    await ledger.heartbeat(run.runId, T1);
    expect(await ledger.listRunning()).toEqual([{ run, lastSeenAt: T1 }]);
    expect(await ledger.getRun(run.runId)).toEqual(run);
    await ledger.releaseSlot(run.runId);
    await ledger.release(run.runId, T1);
    expect(inner.releasedSlots).toEqual([run.runId]);
    expect(inner.releasedClaims).toEqual([{ repo: run.repo, ticket: run.ticket }]);
    expect(await ledger.claimFollowUp(run, T1)).toBeUndefined();
    expect(await ledger.listQueued()).toEqual([]);
    expect(await ledger.getLedgerRecord(run.runId)).toEqual({ ...run, slotAcquiredAt: T0, runnerStartedAt: T1 });
  });
});
