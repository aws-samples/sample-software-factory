// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { beforeEach, describe, expect, it } from "vitest";
import { createSnapshotScheduler, SNAPSHOT_MAX_AGE_MS, SNAPSHOT_MIN_INTERVAL_MS } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeSnapshots } from "../../src/fakes/fake-snapshots.js";

const REPO = "factory-org/target";
const OTHER = "factory-org/other";
const MIN = 60_000;

let clock: FakeClock;
let snapshots: FakeSnapshots;
let tick: () => Promise<void>;

beforeEach(() => {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  snapshots = new FakeSnapshots(clock);
  tick = createSnapshotScheduler({ snapshots, clock }, { repos: [REPO, OTHER] }).tick;
});

/** Ticks every `every` ms for `total` ms. */
async function run(total: number, every = 5 * MIN) {
  for (let t = 0; t < total; t += every) {
    await tick();
    clock.advance(every);
  }
}

describe("Runner snapshot rebuilds", () => {
  it("builds every Target repo's first snapshot on the first tick", async () => {
    await tick();
    expect(snapshots.builds.map((b) => b.repo)).toEqual([REPO, OTHER]);
  });

  it("rebuild when main moves, but at most every 30 minutes however often it moves", async () => {
    await tick();
    snapshots.finish(REPO);
    for (let i = 1; i <= 13; i++) {
      snapshots.moveMain(REPO, `main-${i}`); // main moves every 5 minutes for an hour
      await run(5 * MIN);
      snapshots.finish(REPO);
    }
    const builds = snapshots.builds.filter((b) => b.repo === REPO);
    expect(builds.length).toBe(3); // the first, then one per 30 minutes
    for (let i = 1; i < builds.length; i++) expect(builds[i]!.at.getTime() - builds[i - 1]!.at.getTime()).toBeGreaterThanOrEqual(SNAPSHOT_MIN_INTERVAL_MS);
    expect(builds.at(-1)!.mainSha).not.toBe("main-0");
  });

  it("doesn't rebuild while main stays put, until the snapshot is nearly a day old", async () => {
    await tick();
    snapshots.finish(REPO);
    await run(SNAPSHOT_MAX_AGE_MS - 5 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(1);
    await run(10 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(2);
    expect(SNAPSHOT_MAX_AGE_MS).toBeLessThan(24 * 60 * MIN);
  });

  it("never starts a second build while one is running, and retries a failed one after the interval", async () => {
    await tick();
    snapshots.moveMain(REPO, "main-1");
    await run(60 * MIN); // still building
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(1);

    snapshots.finish(REPO, "failed");
    await tick();
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(2);
  });

  it("rebuilds on the next tick when the Runner image definition changes, without waiting out the 30-minute interval", async () => {
    await tick();
    snapshots.finish(REPO);
    clock.advance(5 * MIN);
    snapshots.changeDefinition("definition-2");
    await tick();
    const builds = snapshots.builds.filter((b) => b.repo === REPO);
    expect(builds).toHaveLength(2);
    expect(builds[1]!.at.getTime() - builds[0]!.at.getTime()).toBeLessThan(SNAPSHOT_MIN_INTERVAL_MS);
    expect(builds[1]!.definitionHash).toBe("definition-2");
    // Built: no further rebuild for the same definition until main moves or the snapshot ages.
    snapshots.finish(REPO);
    await run(20 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(2);
  });

  it("never starts a second build while one is running, even when the definition changes", async () => {
    await tick();
    snapshots.changeDefinition("definition-2");
    await run(60 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(1);
    snapshots.finish(REPO);
    await tick();
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(2);
  });

  it("rebuilds a snapshot whose build recorded no definition (built before definitions were recorded)", async () => {
    await tick();
    snapshots.finish(REPO);
    snapshots.forgetDefinition(REPO);
    clock.advance(5 * MIN);
    await tick();
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(2);
  });

  it("retries a failed build of the current definition only after the interval, not on every tick", async () => {
    await tick();
    snapshots.finish(REPO);
    clock.advance(5 * MIN);
    snapshots.changeDefinition("definition-2");
    await tick();
    snapshots.finish(REPO, "failed");
    await run(25 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(2);
    await run(10 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO)).toHaveLength(3);
  });

  it("starts over on a build stuck for hours", async () => {
    await tick();
    await run(3 * 60 * MIN, 30 * MIN);
    expect(snapshots.builds.filter((b) => b.repo === REPO).length).toBeGreaterThan(1);
  });

  it("keeps going for other repos when one repo's build fails to start", async () => {
    const failing = { ...snapshots, mainTip: snapshots.mainTip.bind(snapshots), definitionHash: snapshots.definitionHash.bind(snapshots), latestBuild: snapshots.latestBuild.bind(snapshots), build: async (repo: string) => (repo === REPO ? Promise.reject(new Error("boom")) : snapshots.build(repo)) };
    const t = createSnapshotScheduler({ snapshots: failing, clock }, { repos: [REPO, OTHER] }).tick;
    await expect(t()).rejects.toThrow(/boom/);
    expect(snapshots.builds.map((b) => b.repo)).toEqual([OTHER]);
  });
});
