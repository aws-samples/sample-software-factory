// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Runner snapshot rebuilds: when each Target repo's per-repo Runner snapshot is rebuilt (#1, story 41). Runs start
// from a snapshot and fetch only what's newer, so the snapshot should stay close to main, but a build costs minutes
// of compute: rebuild when main moves, at most every 30 minutes, and at least daily even if it doesn't. A new Runner
// image definition (a factory deploy changing what the snapshot bakes in) rebuilds on the next tick, so Runs don't
// keep starting from a snapshot of the old definition.
import type { ClockPort, SnapshotBuild, SnapshotPort } from "./ports.js";

/** Main moving starts at most one build per this interval. */
export const SNAPSHOT_MIN_INTERVAL_MS = 30 * 60_000;
/** A snapshot this old is rebuilt even if main hasn't moved, so a ready snapshot is never a day old. */
export const SNAPSHOT_MAX_AGE_MS = 23 * 3600_000;
/** A build still running after this is presumed lost, and started over. */
export const SNAPSHOT_BUILD_TIMEOUT_MS = 2 * 3600_000;

/** Whether a repo whose main is at `mainTip`, with the Runner image definition at `definitionHash`, needs a build now. */
export function snapshotRebuildDue(last: SnapshotBuild | undefined, current: { mainTip: string; definitionHash: string }, now: Date): boolean {
  if (!last) return true;
  const age = now.getTime() - last.startedAt.getTime();
  // Never two builds at once.
  if (last.state === "building") return age >= SNAPSHOT_BUILD_TIMEOUT_MS;
  if (age >= SNAPSHOT_MAX_AGE_MS) return true;
  // A new definition doesn't wait for the interval. A failed build already holds it, so it retries on the interval.
  if (last.definitionHash !== current.definitionHash) return true;
  if (age < SNAPSHOT_MIN_INTERVAL_MS) return false;
  return last.state === "failed" || last.mainSha !== current.mainTip;
}

export interface SnapshotScheduler {
  /** Clock-driven entry point: start every snapshot build that is due. */
  tick(): Promise<void>;
}

export function createSnapshotScheduler(ports: { snapshots: SnapshotPort; clock: ClockPort }, options: { repos: readonly string[] }): SnapshotScheduler {
  return {
    async tick() {
      const errors: unknown[] = [];
      for (const repo of options.repos) {
        try {
          const [last, mainTip, definitionHash] = await Promise.all([ports.snapshots.latestBuild(repo), ports.snapshots.mainTip(repo), ports.snapshots.definitionHash(repo)]);
          if (snapshotRebuildDue(last, { mainTip, definitionHash }, ports.clock.now())) await ports.snapshots.build(repo);
        } catch (err) {
          errors.push(err); // one repo's failure doesn't hold up the others' builds
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, `${errors.length} snapshot builds failed to start`);
    },
  };
}
