// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A model of the merge stage on one Target repo (#21), to compare merge designs before building one. Unlike sim.ts it
// doesn't run the factory core: it models the pipeline (implement, Verify, review, rework) on a global slot cap, with
// the same calibrated Run durations, and varies only what happens once a PR passes review. Its `race` policy was the
// design before ADR-0008 and its `lane` policy is the design since; each was checked against sim.ts (which runs the core).
//
// Policies:
//   race     before ADR-0008 (ADR-0004): fast-forward main if it hasn't moved since the PR's Verify; otherwise rework (merge
//            main in), Verify and review again, and race again.
//   lane     a per-repo merge lane: PRs that passed review wait in a FIFO. The lane takes one at a time. If main moved
//            since its Verify, the factory merges main into the branch itself (GitHub's merge API, no Run) and runs one
//            Verify on the result, then fast-forwards main. No re-review: review judged the PR's own diff, and Verify
//            tests it on top of main. A merge conflict or a failing Verify sends the PR back through rework, Verify
//            and review, and then to the back of the lane.
//   batch    the lane, taking up to `batchSize` PRs at once: merge them all onto main, one Verify, and fast-forward
//            main past all of them. A failing batch is split in half and each half retried (bisection).
import { LIVE_DURATIONS, type Duration } from "./sim.js";
import type { Task } from "../../src/core/ports.js";

export type MergePolicy = "race" | "lane" | "batch";

export interface LaneConfig {
  readonly tickets: number;
  readonly policy: MergePolicy;
  readonly batchSize?: number;
  readonly cap?: number;
  /** Tickets per hour, evenly spaced; unset is a burst, one every 3 s. */
  readonly arrivalPerHour?: number;
  /** Chance that merging main into a PR conflicts, needing a rework Run (lane and batch; the race's rework Run merges anyway). */
  readonly conflictRate?: number;
  /** Chance that a PR fails Verify once combined with main or a batch, though it passed on its own. */
  readonly integrationFailRate?: number;
  readonly seed?: number;
  readonly durations?: Partial<Record<Task, Duration>>;
  readonly runnerStartSec?: number;
}

export interface LaneResult {
  readonly merged: number;
  readonly makespanMin: number;
  readonly mergesPerHour: number;
  readonly filedToMergedP50Min: number;
  readonly filedToMergedP90Min: number;
  readonly runsPerMerged: number;
  readonly runMinPerMerged: number;
  /** Verify Runs the merge stage itself ran (lane and batch), per merged PR. */
  readonly mergeVerifiesPerMerged: number;
}

interface Pr {
  readonly ticket: number;
  readonly filedAt: number;
  /**
   * main's version that this PR's head contains: set when implement or rework commits (rework merges main in). As in
   * the core, a PR can be fast-forwarded only if main hasn't moved since.
   */
  base: number;
  mergedAt?: number;
}

export function simulateLanes(config: LaneConfig): LaneResult {
  const rng = mulberry32(config.seed ?? 1);
  const durations = { ...LIVE_DURATIONS, ...config.durations };
  const cap = config.cap ?? 10;
  const startMs = (config.runnerStartSec ?? 5) * 1000;
  const conflictRate = config.conflictRate ?? 0;
  const integrationFailRate = config.integrationFailRate ?? 0;
  const batchSize = config.policy === "batch" ? (config.batchSize ?? 4) : 1;

  // --- events ---
  let now = 0;
  const events: { at: number; seq: number; run: () => void }[] = [];
  let seq = 0;
  const at = (time: number, run: () => void) => {
    events.push({ at: time, seq: seq++, run });
    events.sort((a, b) => a.at - b.at || a.seq - b.seq);
  };

  // --- Runs on the global cap, FIFO ---
  let free = cap;
  const waiting: (() => void)[] = [];
  let runs = 0;
  let runMs = 0;
  let mergeVerifies = 0;
  const run = (task: Task, done: () => void, onStart?: () => void) => {
    const go = () => {
      free--;
      onStart?.();
      runs++;
      const ms = startMs + sample(durations[task], rng) * 1000;
      runMs += ms;
      at(now + ms, () => {
        free++;
        const next = waiting.shift();
        if (next) next();
        done();
      });
    };
    if (free > 0) go();
    else waiting.push(go);
  };

  // --- the repo ---
  let main = 0; // bumps on every merge
  const prs: Pr[] = [];
  const merge = (pr: Pr) => {
    main++;
    pr.mergedAt = now;
  };

  // implement → Verify → review, then the merge stage
  const verifyAndReview = (pr: Pr) => run("verify", () => run("review", () => reviewed(pr)));
  // The Runner is seeded with main as it is when the Run starts, so that's what the commit contains.
  const commit = (task: "implement" | "rework", pr: Pr) => {
    let seeded = main;
    run(
      task,
      () => {
        pr.base = seeded;
        verifyAndReview(pr);
      },
      () => (seeded = main),
    );
  };
  const rework = (pr: Pr) => commit("rework", pr);

  // --- race: before ADR-0008 ---
  const race = (pr: Pr) => {
    if (pr.base === main) merge(pr);
    else rework(pr); // base-moved: rework merges main in, then Verify and review again
  };

  // --- lane and batch ---
  const lane: Pr[] = [];
  let laneBusy = false;
  const pumpLane = () => {
    if (laneBusy || lane.length === 0) return;
    laneBusy = true;
    const batch = lane.splice(0, batchSize);
    tryBatch(batch, () => {
      laneBusy = false;
      pumpLane();
    });
  };
  /** Lands what it can of `batch` on main, sends the rest back to rework, then calls `done`. */
  const tryBatch = (batch: Pr[], done: () => void) => {
    // One PR whose Verified head already contains today's main lands with no further Run.
    if (batch.length === 1 && batch[0]!.base === main) {
      merge(batch[0]!);
      return done();
    }
    // Merging main (and the rest of the batch) in: a conflicting PR leaves for rework.
    const clean = batch.filter((pr) => {
      if (rng() >= conflictRate) return true;
      rework(pr);
      return false;
    });
    if (clean.length === 0) return done();
    mergeVerifies++;
    const breaks = clean.map(() => rng() < integrationFailRate);
    run("verify", () => {
      if (!breaks.some(Boolean)) {
        for (const pr of clean) merge(pr); // main moves past the whole batch, which Verify tested as one
        return done();
      }
      if (clean.length === 1) {
        rework(clean[0]!); // fails on main: back through rework, Verify and review
        return done();
      }
      // Bisect: retry each half on its own.
      const half = Math.ceil(clean.length / 2);
      const [a, b] = [clean.slice(0, half), clean.slice(half)];
      tryBatch(a, () => tryBatch(b, done));
    });
  };

  const reviewed = (pr: Pr) => {
    if (config.policy === "race") return race(pr);
    lane.push(pr);
    pumpLane();
  };

  // --- arrivals: picked up by the next poll, within a minute ---
  const spacing = config.arrivalPerHour ? 3_600_000 / config.arrivalPerHour : 3_000;
  for (let i = 0; i < config.tickets; i++) {
    const filedAt = i * spacing;
    const pickup = filedAt + 60_000 - (filedAt % 60_000);
    at(pickup, () => {
      const pr: Pr = { ticket: i + 1, filedAt, base: -1 };
      prs.push(pr);
      commit("implement", pr);
    });
  }

  while (events.length > 0) {
    const e = events.shift()!;
    now = e.at;
    e.run();
  }

  const merged = prs.filter((p) => p.mergedAt !== undefined);
  const toMerge = merged.map((p) => p.mergedAt! - p.filedAt).sort((a, b) => a - b);
  const makespan = Math.max(...merged.map((p) => p.mergedAt!));
  return {
    merged: merged.length,
    makespanMin: makespan / 60_000,
    mergesPerHour: merged.length > 1 ? merged.length / (makespan / 3_600_000) : 0,
    filedToMergedP50Min: nearestRank(toMerge, 50) / 60_000,
    filedToMergedP90Min: nearestRank(toMerge, 90) / 60_000,
    runsPerMerged: runs / merged.length,
    runMinPerMerged: runMs / 60_000 / merged.length,
    mergeVerifiesPerMerged: mergeVerifies / merged.length,
  };
}

function nearestRank(sorted: readonly number[], p: number): number {
  return sorted.length === 0 ? 0 : sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function sample(d: Duration, rng: () => number): number {
  const sigma = Math.log(d.p90Sec / d.p50Sec) / 1.2816;
  const u1 = Math.max(rng(), 1e-12);
  const u2 = rng();
  return d.p50Sec * Math.exp(sigma * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
