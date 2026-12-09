// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SeedCache } from "../../src/adapters/github-app/seed-cache.js";

describe("SeedCache (#42)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "seed-cache-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("gives each repo its own directory under the root, named by a hash, never by the repo's name", () => {
    const cache = new SeedCache({ root });
    expect(cache.dir("org/a")).not.toBe(cache.dir("org/b"));
    expect(cache.dir("org/a").startsWith(root + "/")).toBe(true);
    expect(basename(cache.dir("org/a"))).toMatch(/^[0-9a-f]{32}$/);
  });

  it("runs one use of a repo at a time, in order, even after one fails; other repos don't wait", async () => {
    const cache = new SeedCache({ root });
    const log: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const first = cache.use("org/a", async () => {
      log.push("a1 start");
      await held;
      log.push("a1 end");
      throw new Error("a1 failed");
    });
    const second = cache.use("org/a", async () => {
      log.push("a2");
      return 2;
    });
    const other = cache.use("org/b", async () => {
      log.push("b");
      return "b";
    });
    expect(await other).toBe("b");
    release();
    await expect(first).rejects.toThrow("a1 failed");
    expect(await second).toBe(2);
    expect(log.slice(2)).toEqual(["a1 end", "a2"]); // b finished while a1 was still running
    expect(log.slice(0, 2).sort()).toEqual(["a1 start", "b"]);
  });

  it("keeps at most maxRepos repos, dropping the least recently used, but never one in use", async () => {
    const cache = new SeedCache({ root, maxRepos: 2 });
    const fill = (repo: string) => cache.use(repo, (dir) => writeFile(join(dir, "HEAD"), repo));
    await fill("org/a");
    await fill("org/b");
    await fill("org/a"); // a is now the most recent
    await fill("org/c");
    expect((await readdir(root)).sort()).toEqual([basename(cache.dir("org/a")), basename(cache.dir("org/c"))].sort());

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const busy = cache.use("org/a", () => held);
    await fill("org/d"); // a is in use, so it stays though the oldest
    expect(await readdir(root)).toContain(basename(cache.dir("org/a")));
    release();
    await busy;
  });

  it("picks up repos an earlier runtime left in the root, and evicts others to make room", async () => {
    const leftover = join(root, "0".repeat(32));
    await mkdir(leftover);
    const cache = new SeedCache({ root, maxRepos: 4 });
    await cache.use("org/a", async () => {});
    expect(await readdir(root)).toContain(basename(leftover));
    await cache.evictOthers("org/a");
    expect(await readdir(root)).toEqual([basename(cache.dir("org/a"))]);
  });
});
