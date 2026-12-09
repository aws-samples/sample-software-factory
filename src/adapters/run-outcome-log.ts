// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Logs each Run's outcome, once, as the Ledger records it. This runs in the core's Lambda, outside the Runner: the
// factory's outcome alarms (failed and stuck Runs, #14) count these entries with a metric filter on the core's log
// group only, so nothing a Runner writes can raise or silence them.
import type { LedgerPort, RunOutcome, Task } from "../core/ports.js";

/** Marks a log entry as a Run's recorded outcome. The core Lambda's metric filter matches on it. */
export const RUN_OUTCOME_EVENT = "run-outcome";

/** One Run's Ledger record as logged when it ends. Bundle locations are left out. */
export interface RunOutcomeLogEntry {
  readonly event: typeof RUN_OUTCOME_EVENT;
  readonly runId: string;
  readonly repo: string;
  readonly ticket: number;
  readonly task: Task;
  readonly outcome: RunOutcome;
  readonly prUrl?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  /** When the Run took its slot, and how long it waited for it after its Claim. Absent if it never got one. */
  readonly slotAcquiredAt?: string;
  readonly queueWaitMs?: number;
  /** When its Runner was first seen alive, and how long that took after the slot. Absent if it never started. */
  readonly runnerStartedAt?: string;
  readonly runnerStartMs?: number;
}

/**
 * Wraps a Ledger so every outcome it records is also logged, as one object. Pass the object to `console.log` on its
 * own: with the Lambda's JSON log format it then lands as the entry's `message` object, which the metric filter reads.
 */
export function logRunOutcomes(ledger: LedgerPort, log: (entry: RunOutcomeLogEntry) => void = (entry) => console.log(entry)): LedgerPort {
  return {
    claim: (trigger, now) => ledger.claim(trigger, now),
    hasTrigger: (id) => ledger.hasTrigger(id),
    claimFollowUp: (ticket, now) => ledger.claimFollowUp(ticket, now),
    getRun: (runId) => ledger.getRun(runId),
    acquireSlot: (runId, cap, now, repoCap) => ledger.acquireSlot(runId, cap, now, repoCap),
    releaseSlot: (runId) => ledger.releaseSlot(runId),
    enqueue: (runId, now) => ledger.enqueue(runId, now),
    listQueued: () => ledger.listQueued(),
    heartbeat: (runId, now) => ledger.heartbeat(runId, now),
    listRunning: () => ledger.listRunning(),
    release: (runId, now) => ledger.release(runId, now),
    listIdleTickets: () => ledger.listIdleTickets(),
    forgetIdleTicket: (ticket, runId) => ledger.forgetIdleTicket(ticket, runId),
    getLedgerRecord: (runId) => ledger.getLedgerRecord(runId),
    pollFrom: () => ledger.pollFrom(),
    advancePollFrom: (at) => ledger.advancePollFrom(at),
    enqueueMerge: (entry, now) => ledger.enqueueMerge(entry, now),
    takeMergeTurn: (repo, now) => ledger.takeMergeTurn(repo, now),
    mergeTurn: (repo) => ledger.mergeTurn(repo),
    setMergeTurnRun: (repo, ticket, runId) => ledger.setMergeTurnRun(repo, ticket, runId),
    listMergeLane: (repo) => ledger.listMergeLane(repo),
    endMergeTurn: (repo, ticket, end, now) => ledger.endMergeTurn(repo, ticket, end, now),
    leaveMergeLane: (repo, ticket) => ledger.leaveMergeLane(repo, ticket),
    listMergeLanes: () => ledger.listMergeLanes(),
    writeBudget: () => ledger.writeBudget(),
    reserveWrite: (now, policy) => ledger.reserveWrite(now, policy),
    pushBackWrites: (until) => ledger.pushBackWrites(until),
    async recordOutcome(record) {
      const recorded = await ledger.recordOutcome(record);
      if (recorded) {
        // The timings are on the Run's record, not the outcome the core reports, so read them back once.
        const timings = await ledger.getLedgerRecord(record.runId);
        const slot = timings?.slotAcquiredAt;
        const runner = timings?.runnerStartedAt;
        log({
          event: RUN_OUTCOME_EVENT,
          runId: record.runId,
          repo: record.repo,
          ticket: record.ticket,
          task: record.task,
          outcome: record.outcome,
          ...(record.prUrl === undefined ? {} : { prUrl: record.prUrl }),
          startedAt: record.startedAt.toISOString(),
          finishedAt: record.finishedAt.toISOString(),
          durationMs: record.finishedAt.getTime() - record.startedAt.getTime(),
          ...(slot === undefined ? {} : { slotAcquiredAt: slot.toISOString(), queueWaitMs: slot.getTime() - record.startedAt.getTime() }),
          ...(runner === undefined || slot === undefined ? {} : { runnerStartedAt: runner.toISOString(), runnerStartMs: runner.getTime() - slot.getTime() }),
        });
      }
      return recorded;
    },
  };
}
