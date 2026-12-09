// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// GitHub's write budget per App identity (#27, ADR-0011): the arithmetic the Ledger and the paced writer share, and
// the core's admission rule. Pure: no I/O, so the fake Ledger, the DynamoDB Ledger and the core all agree.
//
// GitHub documents "no more than 80 content-generating requests per minute and no more than 500 ... per hour" per
// App, and asks integrations to send mutations "at least one second" apart. The Ledger keeps one item per App
// identity: the next free send time (spacing writes 1 s apart holds them to 60 a minute) and the writes counted per
// 5-minute bucket over the last hour, which give the writes in any 60 minutes to within part of one bucket.
import type { RunRecord, Task, WriteBucket, WriteBudgetState, WritePolicy, WriteReservation } from "./ports.js";

export const HOUR_MS = 3_600_000;

/** How finely the last hour's writes are counted. */
export const WRITE_BUCKET_MS = 5 * 60_000;

/** One write a second: GitHub's guidance for mutations, and 60 a minute, under its 80. */
export const DEFAULT_WRITE_SPACING_MS = 1_000;

/** Writes an hour the factory lets itself make: GitHub's 500, less headroom for writes that can't wait (ADR-0011). */
export const DEFAULT_HOURLY_WRITE_BUDGET = 450;

/**
 * Writes in the 60 minutes up to `at`: every bucket inside the window, and the share of the one straddling its start,
 * as if that bucket's writes were spread evenly. Writes already reserved for later than `at` count too.
 */
export function writesInLastHour(state: WriteBudgetState | undefined, at: Date): number {
  const from = at.getTime() - HOUR_MS;
  let writes = 0;
  for (const b of state?.buckets ?? []) {
    const start = b.start.getTime();
    if (start + WRITE_BUCKET_MS <= from) continue;
    writes += start >= from ? b.used : (b.used * (start + WRITE_BUCKET_MS - from)) / WRITE_BUCKET_MS;
  }
  return writes;
}

/** The earliest time from `from`, to the nearest 15 s, at which one more write fits under `budget`, given no others. */
export function budgetFreesAt(state: WriteBudgetState | undefined, from: Date, budget: number): Date {
  for (let t = from.getTime(); t <= from.getTime() + HOUR_MS + WRITE_BUCKET_MS; t += 15_000) {
    if (writesInLastHour(state, new Date(t)) + 1 <= budget) return new Date(t);
  }
  return new Date(from.getTime() + HOUR_MS + WRITE_BUCKET_MS);
}

/** `buckets` with one more write in `at`'s bucket, dropping buckets that are out of any window ending at `at` or later. */
function countWrite(buckets: readonly WriteBucket[], at: Date): WriteBucket[] {
  const start = Math.floor(at.getTime() / WRITE_BUCKET_MS) * WRITE_BUCKET_MS;
  const kept = buckets.filter((b) => b.start.getTime() + WRITE_BUCKET_MS > at.getTime() - HOUR_MS);
  const i = kept.findIndex((b) => b.start.getTime() === start);
  if (i >= 0) return kept.map((b, j) => (j === i ? { start: b.start, used: b.used + 1 } : b));
  return [...kept, { start: new Date(start), used: 1 }].sort((a, b) => a.start.getTime() - b.start.getTime());
}

/**
 * Decides one write's reservation against the item's state at `now`: the send time is the next free one, never
 * before `now`. Refused, with nothing counted and the next send time left as it is, if the wait would exceed
 * `policy.maxWaitMs`, or if `policy.hourlyBudget` is set and the write wouldn't fit under it. Otherwise the write is
 * counted in its send time's bucket and the next free send time moves one spacing past it.
 */
export function reserveWrite(state: WriteBudgetState | undefined, now: Date, policy: WritePolicy): { reservation: WriteReservation; next?: WriteBudgetState } {
  const start = new Date(Math.max(now.getTime(), state?.nextSendAt.getTime() ?? 0));
  const waitMs = start.getTime() - now.getTime();
  if (waitMs > policy.maxWaitMs) return { reservation: { reserved: false, reason: "backlog", retryAt: new Date(start.getTime() - policy.maxWaitMs) } };
  if (policy.hourlyBudget !== undefined && writesInLastHour(state, start) + 1 > policy.hourlyBudget) {
    return { reservation: { reserved: false, reason: "hourly-budget", retryAt: budgetFreesAt(state, start, policy.hourlyBudget) } };
  }
  return {
    reservation: { reserved: true, sendAt: start },
    next: { nextSendAt: new Date(start.getTime() + policy.spacingMs), buckets: countWrite(state?.buckets ?? [], start) },
  };
}

/** The state once GitHub has pushed back until `until`: nothing sent before then. Never moves the send time back. */
export function pushBack(state: WriteBudgetState | undefined, until: Date): WriteBudgetState | undefined {
  if (state && state.nextSendAt.getTime() >= until.getTime()) return undefined;
  return { nextSendAt: until, buckets: state?.buckets ?? [] };
}

// --- admission (ADR-0011) ---

/**
 * GitHub writes a Ticket still makes to reach a merge on the merge lane, from the start of a Run of each kind, counting
 * the Run's own: implement pushes, opens the PR and comments (3); Verify posts a check run (1); review posts a review
 * (1); the lane merges main in (1), posts the lane Verify's check run (1), marks the PR ready (1), fast-forwards main
 * (1) and comments (1). That is 10 for a Ticket, which matches what the load tests measured (a3: 10.0 per Ticket).
 * Explore adds its comment to implement's 10. Rework pushes, then goes the way implement does after its PR exists.
 */
export const WRITES_TO_MERGE: Readonly<Record<Task | "lane-verify" | "lane-wait", number>> = {
  explore: 11,
  implement: 10,
  rework: 8,
  verify: 7,
  review: 6,
  "lane-verify": 4,
  /** A PR waiting in the merge lane, ready or waiting: the lane's merge, then its Verify's four. */
  "lane-wait": 5,
};

/**
 * How far ahead admission looks for writes sliding out of the hour: none. Looking ahead admits more in steady
 * overload, but in a burst the admitted Tickets write before the old writes have slid out, so finished Runs' writes
 * get deferred and the hour goes over the budget (`docs/research/write-budget-results.md`, ADR-0011).
 */
export const ADMISSION_HORIZON_MS = 0;

/** The writes `run`'s Ticket still makes, from this Run on, to merge. */
export function writesToMerge(run: Pick<RunRecord, "task" | "triggers">): number {
  if (run.task === "verify" && run.triggers.some((t) => t.mergeLane)) return WRITES_TO_MERGE["lane-verify"];
  return WRITES_TO_MERGE[run.task];
}

/** What admission saw: the budget, the writes the hour holds, and the writes the Tickets already under way still need. */
export interface WriteBudgetView {
  readonly hourlyBudget: number;
  /** Writes in the last 60 minutes, now. */
  readonly usedLastHour: number;
  /** Writes made in the last hour that will still count at the admission horizon (by default, now). */
  readonly usedAtHorizon: number;
  /** Writes the Tickets under way still need to merge. */
  readonly reserved: number;
}

/**
 * Whether a new Ticket's first Run may start: only if the writes it needs to merge fit in the budget once the Tickets
 * already under way have theirs. Writes made over an hour before the horizon have slid out by then.
 */
export function admitsNewWork(view: WriteBudgetView, needs: number): boolean {
  return view.usedAtHorizon + view.reserved + needs <= view.hourlyBudget;
}
