// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The write budget's arithmetic (#27, ADR-0011): the sliding hour, reservations, and the admission rule.
import { describe, expect, it } from "vitest";
import {
  admitsNewWork,
  budgetFreesAt,
  HOUR_MS,
  pushBack,
  reserveWrite,
  WRITE_BUCKET_MS,
  WRITES_TO_MERGE,
  writesInLastHour,
  writesToMerge,
  type RunRecord,
  type WriteBudgetState,
} from "../../src/core/index.js";

const H0 = Date.parse("2026-12-01T12:00:00Z");
const at = (minutes: number) => new Date(H0 + minutes * 60_000);
/** Writes per 5-minute bucket, from `at(start)`. */
const state = (buckets: Record<number, number>, nextSendAt = at(0)): WriteBudgetState => ({
  nextSendAt,
  buckets: Object.entries(buckets).map(([minute, used]) => ({ start: at(Number(minute)), used })),
});
const policy = { spacingMs: 1_000, maxWaitMs: 20_000 };

describe("the sliding hour", () => {
  it("counts every 5-minute bucket inside the last 60 minutes, and the share of the one straddling its start", () => {
    const s = state({ 0: 100, 30: 50, 55: 10 });
    expect(writesInLastHour(s, at(55))).toBe(160);
    expect(writesInLastHour(s, at(60))).toBe(160); // the window starts at the first bucket's start
    expect(writesInLastHour(s, at(62))).toBe(60 + 60); // 3 of its 5 minutes still inside
    expect(writesInLastHour(s, at(65))).toBe(60);
    expect(writesInLastHour(s, at(120))).toBe(0);
    expect(writesInLastHour(undefined, at(5))).toBe(0);
  });

  it("finds when one more write fits, to the nearest 15 s, as old writes slide out", () => {
    expect(budgetFreesAt(state({ 0: 450 }), at(10), 450)).toEqual(new Date(at(60).getTime() + 15_000));
    expect(budgetFreesAt(state({ 0: 50 }), at(10), 450)).toEqual(at(10));
  });
});

describe("reserving a write", () => {
  it("sends at once when the line is clear, counts it in its bucket, and moves the next free send time one spacing on", () => {
    const { reservation, next } = reserveWrite(undefined, new Date(H0 + 7_000), policy);
    expect(reservation).toEqual({ reserved: true, sendAt: new Date(H0 + 7_000) });
    expect(next).toEqual({ nextSendAt: new Date(H0 + 8_000), buckets: [{ start: at(0), used: 1 }] });
  });

  it("queues writes behind each other, one spacing apart", () => {
    let s: WriteBudgetState | undefined;
    const sends: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = reserveWrite(s, at(0), policy);
      if (!r.reservation.reserved) throw new Error("refused");
      sends.push(r.reservation.sendAt.getTime() - H0);
      s = r.next;
    }
    expect(sends).toEqual([0, 1_000, 2_000]);
    expect(s!.buckets).toEqual([{ start: at(0), used: 3 }]);
  });

  it("refuses a wait over the caller's longest, changing nothing", () => {
    const s = state({}, new Date(H0 + 25_000));
    expect(reserveWrite(s, at(0), policy)).toEqual({ reservation: { reserved: false, reason: "backlog", retryAt: new Date(H0 + 5_000) } });
    expect(reserveWrite(s, at(0), { ...policy, maxWaitMs: 30_000 }).reservation).toEqual({ reserved: true, sendAt: new Date(H0 + 25_000) });
  });

  it("refuses a write over the hourly budget only when the caller gives one", () => {
    const full = state({ 0: 450 }, at(30));
    expect(reserveWrite(full, at(30), { ...policy, hourlyBudget: 450 }).reservation).toMatchObject({ reserved: false, reason: "hourly-budget", retryAt: new Date(at(60).getTime() + 15_000) });
    expect(reserveWrite(full, at(30), policy).next!.buckets).toEqual([
      { start: at(0), used: 450 },
      { start: at(30), used: 1 },
    ]);
  });

  it("counts a write in the bucket of its send time, and drops buckets no window can hold any more", () => {
    const s = state({ 0: 7, 30: 3 }, new Date(at(65).getTime() + 30_000));
    const { next } = reserveWrite(s, at(65), { ...policy, maxWaitMs: 60_000 });
    expect(next!.buckets).toEqual([
      { start: at(30), used: 3 },
      { start: at(65), used: 1 },
    ]);
    // A bucket partly inside the window is kept.
    expect(reserveWrite(state({ 0: 7, 30: 3 }, at(64)), at(64), policy).next!.buckets[0]).toEqual({ start: at(0), used: 7 });
    expect(WRITE_BUCKET_MS).toBe(5 * 60_000);
    expect(HOUR_MS).toBe(60 * 60_000);
  });

  it("is pushed back, never forward, keeping the count", () => {
    const s = state({ 0: 7 }, at(1));
    expect(pushBack(s, at(3))).toEqual(state({ 0: 7 }, at(3)));
    expect(pushBack(s, at(0))).toBeUndefined();
    expect(pushBack(undefined, at(2))).toEqual({ nextSendAt: at(2), buckets: [] });
  });
});

describe("admission", () => {
  const run = (task: RunRecord["task"], mergeLane = false): RunRecord => ({
    runId: "r",
    repo: "o/r",
    ticket: 1,
    task,
    triggers: [{ id: "t", repo: "o/r", ticket: 1, task, ...(mergeLane ? { mergeLane: true as const } : {}) }],
    startedAt: at(0),
    runNumber: 1,
  });

  it("counts the writes a Ticket still makes to merge, from each stage", () => {
    expect(["implement", "explore", "rework", "verify", "review"].map((t) => writesToMerge(run(t as RunRecord["task"])))).toEqual([10, 11, 8, 7, 6]);
    expect(writesToMerge(run("verify", true))).toBe(WRITES_TO_MERGE["lane-verify"]);
  });

  it("admits new work only if its writes fit once the Tickets under way have theirs", () => {
    const view = { hourlyBudget: 450, usedLastHour: 400, usedAtHorizon: 300, reserved: 140 };
    expect(admitsNewWork(view, 10)).toBe(true);
    expect(admitsNewWork({ ...view, reserved: 141 }, 10)).toBe(false);
  });
});
