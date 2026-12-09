// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateMicrovmImageRequest } from "@aws-sdk/client-lambda-microvms";
import { DirectoryArtifactStore } from "../../src/adapters/artifacts.js";
import { runnerImageName } from "../../src/adapters/microvm/images.js";
import { SNAPSHOT_BUILD_TIMEOUT_MS } from "../../src/core/index.js";
import { RUN_WORKFLOW_TIMEOUT_SECONDS } from "../../src/adapters/microvm/limits.js";
import {
  IMAGE_VERSION_RETIRE_MS,
  KEEP_IMAGE_VERSIONS,
  MAX_VERSION_DELETES_PER_BUILD,
  MicrovmSnapshots,
  readImageFiles,
  retiredImageVersions,
  SNAPSHOTS_PREFIX,
  type MicrovmImages,
  type MicrovmImageVersionInfo,
  type MicrovmSnapshotsOptions,
} from "../../src/adapters/microvm/snapshots.js";
import { IMAGE_DIR } from "../support/local-microvm.js";

const REPO = "factory-org/target";
const MAIN = "a".repeat(40);
const ENV = { region: "us-west-2", account: "111111111111" };

class FakeImages implements MicrovmImages {
  readonly builds: { req: CreateMicrovmImageRequest; existing?: string }[] = [];
  state = "CREATING";
  active: string | undefined;
  readonly descriptions = new Map<string, string>();
  async get() {
    return this.builds.length ? { state: this.state, ...(this.active ? { latestActiveImageVersion: this.active } : {}) } : undefined;
  }
  async versionDescription(_arn: string, v: string) {
    return this.descriptions.get(v);
  }
  async build(req: CreateMicrovmImageRequest, existing?: string) {
    this.builds.push({ req, ...(existing ? { existing } : {}) });
    this.descriptions.set(String(this.builds.length), req.description ?? "");
  }
  listed: MicrovmImageVersionInfo[] = [];
  readonly deleted: string[] = [];
  async versions() {
    return this.listed;
  }
  async deleteVersion(_arn: string, version: string) {
    this.deleted.push(version);
  }
}

let dir: string;
let store: DirectoryArtifactStore;
let images: FakeImages;
let snapshots: MicrovmSnapshots;
let imageFiles: Record<string, Uint8Array>;
const seedBytes = new TextEncoder().encode("# v2 git bundle\nseed\n\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "snapshots-"));
  store = new DirectoryArtifactStore(join(dir, "artifacts"));
  images = new FakeImages();
  imageFiles = await readImageFiles(IMAGE_DIR);
  snapshots = builder();
});

function builder(extra: Partial<MicrovmSnapshotsOptions> = {}) {
  return new MicrovmSnapshots({
    seeds: { fetchSeed: async (req) => (req.branch === "main" && !req.since ? { bytes: seedBytes, baseSha: MAIN, mainSha: MAIN } : Promise.reject(new Error("unexpected seed"))) },
    tips: { mainTip: async () => MAIN },
    store,
    images,
    imageFiles: async () => imageFiles,
    env: ENV,
    buildRoleArn: "arn:aws:iam::111111111111:role/build",
    now: () => new Date("2026-12-01T12:00:00Z"),
    ...extra,
  });
}

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Runner snapshot builder", () => {
  it("builds the repo's image from the Runner image's files and a bundle of main fetched outside the Runner", async () => {
    await snapshots.build(REPO);
    const [{ req }] = images.builds as [{ req: CreateMicrovmImageRequest }];
    expect(req).toMatchObject({ name: runnerImageName(REPO), buildRoleArn: "arn:aws:iam::111111111111:role/build", cpuConfigurations: [{ architecture: "X86_64" }] });
    expect(req.description).toContain(`main=${MAIN}`);
    expect(req.hooks?.microvmHooks?.run).toBe("ENABLED"); // delivers the Run's job token

    const uri = (req.codeArtifact as { uri: string }).uri;
    const zipPath = join(dir, "code.zip");
    await writeFile(zipPath, await store.readLocation(uri));
    const listing = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" }).trim().split("\n").sort();
    expect(listing).toEqual([...Object.keys(await readImageFiles(IMAGE_DIR)), "repo.bundle"].sort());
    const out = join(dir, "x");
    execFileSync("unzip", ["-q", zipPath, "-d", out]);
    expect(await readFile(join(out, "repo.bundle"))).toEqual(Buffer.from(seedBytes));
    expect(((await stat(join(out, "prepare.sh"))).mode & 0o777).toString(8)).toBe("755");
  });

  it("creates the image once, then adds versions", async () => {
    await snapshots.build(REPO);
    await snapshots.build(REPO);
    expect(images.builds[0]!.existing).toBeUndefined();
    expect(images.builds[1]!.existing).toBe(`arn:aws:lambda:us-west-2:111111111111:microvm-image:${runnerImageName(REPO)}`);
  });

  it("reports the latest build's state and the commit of main it holds", async () => {
    expect(await snapshots.latestBuild(REPO)).toBeUndefined();
    await snapshots.build(REPO);
    expect(await snapshots.latestBuild(REPO)).toEqual({ mainSha: MAIN, definitionHash: await snapshots.definitionHash(REPO), startedAt: new Date("2026-12-01T12:00:00Z"), state: "building" });
    images.state = "CREATED";
    expect((await snapshots.latestBuild(REPO))!.state).toBe("ready");
    images.state = "UPDATE_FAILED";
    expect((await snapshots.latestBuild(REPO))!.state).toBe("failed");
  });

  it("starts Runs from the latest active version, with main's commit from that version, or from none yet", async () => {
    await snapshots.build(REPO);
    expect(await snapshots.current(REPO)).toBeUndefined();
    images.active = "1";
    expect(await snapshots.current(REPO)).toEqual({ imageVersion: "1", mainSha: MAIN });
  });
});

describe("Runner image definition", () => {
  it("hashes everything the image bakes in besides main, the same way every time", async () => {
    const hash = await snapshots.definitionHash(REPO);
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(await builder().definitionHash(REPO)).toBe(hash);
    // Main moving changes the bundle, not the definition.
    expect(await builder({ tips: { mainTip: async () => "b".repeat(40) } }).definitionHash(REPO)).toBe(hash);
  });

  it("changes when any image file changes, is added or is renamed", async () => {
    const before = await snapshots.definitionHash(REPO);
    imageFiles = { ...imageFiles, "agent.sh": new TextEncoder().encode("#!/usr/bin/env bash\necho changed\n") };
    const edited = await snapshots.definitionHash(REPO);
    expect(edited).not.toBe(before);
    imageFiles = { ...imageFiles, "extra.sh": new Uint8Array() };
    expect(await snapshots.definitionHash(REPO)).not.toBe(edited);
    const { "extra.sh": extra, ...rest } = imageFiles;
    imageFiles = { ...rest, "extra2.sh": extra! };
    expect(await snapshots.definitionHash(REPO)).not.toBe(edited);
  });

  it("changes when the image's build settings change (its memory, say)", async () => {
    expect(await builder({ memoryMiB: 8192 }).definitionHash(REPO)).not.toBe(await snapshots.definitionHash(REPO));
  });

  it("is recorded with each build and in each image version's description, next to main's commit", async () => {
    await snapshots.build(REPO);
    const hash = await snapshots.definitionHash(REPO);
    expect(images.builds[0]!.req.description).toBe(`Runner snapshot of ${REPO}, main=${MAIN}, definition=${hash}`);
    expect((await snapshots.latestBuild(REPO))!.definitionHash).toBe(hash);
  });

  it("is missing from a build recorded before definitions were, so the core rebuilds it", async () => {
    await store.put(`${SNAPSHOTS_PREFIX}${runnerImageName(REPO)}/latest.json`, JSON.stringify({ mainSha: MAIN, startedAt: "2026-12-01T11:00:00.000Z" }));
    images.builds.push({ req: {} as CreateMicrovmImageRequest });
    images.state = "CREATED";
    const last = await snapshots.latestBuild(REPO);
    expect(last).toMatchObject({ mainSha: MAIN, state: "ready" });
    expect(last!.definitionHash).toBeUndefined();
  });
});

describe("retiring old Runner image versions (#45)", () => {
  const NOW = new Date("2026-12-10T12:00:00Z");
  const HOUR = 3600_000;
  /** Version n, created `hoursAgo` before NOW. */
  const v = (n: number, hoursAgo: number, state = "SUCCESSFUL", updatedHoursAgo?: number): MicrovmImageVersionInfo => ({
    version: String(n),
    state,
    createdAt: new Date(NOW.getTime() - hoursAgo * HOUR),
    ...(updatedHoursAgo !== undefined ? { updatedAt: new Date(NOW.getTime() - updatedHoursAgo * HOUR) } : {}),
  });
  /** A day of builds every half hour, newest is version 48. */
  const day = () => Array.from({ length: 48 }, (_, i) => v(i + 1, (48 - i - 1) / 2));

  it("waits a newer version's build timeout plus the Run workflow's timeout before retiring an older one", () => {
    expect(IMAGE_VERSION_RETIRE_MS).toBe(RUN_WORKFLOW_TIMEOUT_SECONDS * 1000);
    const takeover = (SNAPSHOT_BUILD_TIMEOUT_MS + IMAGE_VERSION_RETIRE_MS) / HOUR;
    const versions = [v(1, 100), v(2, takeover + 0.01), v(3, 3), v(4, 2), v(5, 1)];
    expect(retiredImageVersions(versions, "5", NOW)).toEqual(["1"]);
    expect(retiredImageVersions([v(1, 100), v(2, takeover - 0.01), v(3, 3), v(4, 2), v(5, 1)], "5", NOW)).toEqual([]);
  });

  it("keeps a day's builds to the newest few plus those a Run might still be using", () => {
    const retired = retiredImageVersions(day(), "48", NOW);
    const kept = day().map((x) => x.version).filter((x) => !retired.includes(x));
    // Version n is safe to drop once version n+1 is 5 h old: builds 2.5 h apart in time are 5 builds, plus n+1 itself.
    expect(kept.length).toBeLessThanOrEqual(12);
    expect(kept.length).toBeGreaterThanOrEqual(KEEP_IMAGE_VERSIONS);
    expect(retired).toEqual(retired.slice().sort((a, b) => Number(a) - Number(b))); // oldest first
  });

  it("never retires the latest active version, the newest few, or one still building or being deleted", () => {
    const versions = [v(1, 100), v(2, 99, "IN_PROGRESS"), v(3, 98, "DELETING"), v(4, 97), v(5, 96), v(6, 95), v(7, 94)];
    expect(retiredImageVersions(versions, "1", NOW)).toEqual([]); // newer than the active one: kept
    expect(retiredImageVersions(versions, "7", NOW)).toEqual(["1", "4"]);
    expect(retiredImageVersions(versions, undefined, NOW)).toEqual([]);
  });

  it("keeps every built version when nothing newer succeeded, since Runs may still start from it", () => {
    const versions = [v(1, 100), v(2, 90, "FAILED"), v(3, 80, "FAILED"), v(4, 70, "FAILED"), v(5, 60, "FAILED")];
    expect(retiredImageVersions(versions, "1", NOW)).toEqual(["2"]); // failed ones past the newest few go; version 1 stays
    expect(retiredImageVersions(versions, undefined, NOW)).toEqual(["2"]);
  });

  it("dates a newer version's takeover by its last update when that came after its build timeout", () => {
    const versions = [v(1, 100), v(2, 50, "SUCCESSFUL", 1), v(3, 3), v(4, 2), v(5, 1)];
    // Version 2 updated an hour ago: it may only just have become active, so version 1 stays.
    expect(retiredImageVersions(versions, "5", NOW)).toEqual([]);
  });

  it("deletes retired versions after each build, a bounded number at a time, and logs them", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    images.listed = Array.from({ length: 60 }, (_, i) => v(i + 1, 200 - i));
    images.active = "60";
    await builder({ now: () => NOW }).build(REPO);
    expect(images.deleted).toEqual(Array.from({ length: MAX_VERSION_DELETES_PER_BUILD }, (_, i) => String(i + 1)));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"event":"snapshot-versions-deleted"'));
  });

  it("still builds when listing or deleting versions fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    images.versions = async () => Promise.reject(new Error("throttled"));
    await snapshots.build(REPO);
    expect(images.builds).toHaveLength(1);
    expect(await snapshots.latestBuild(REPO)).toBeDefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("snapshot-versions-delete-failed"));
  });
});
