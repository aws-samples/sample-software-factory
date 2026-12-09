// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Bare repos kept between seed fetches, one per Target repo, so a Run's seed fetch pulls only what is new since the
// last one on this Lambda instance instead of the repo's full history (#42). Without one, every Run fetches all of
// history: 1.3 GB for kubernetes/kubernetes, at least 3 minutes at the core Lambda's share of a vCPU, to send a delta
// of 654 KB. A warm fetch pulled 1.1 MB in about 1 s (docs/research/seed-fetch-benchmark.md, ADR-0020).
//
// Like InstallationTokens (ADR-0013) and the ListingCache, one lives at module scope in the core Lambda. It holds git
// objects and two refs per repo, never a token: git gets the token per process, as before. Each repo has its own
// directory, so one repo's objects can never reach another repo's seed. Uses of one repo run one at a time, and only
// idle repos are evicted. Losing the cache costs one full fetch, never a wrong seed: the adapter wipes a repo that
// fails and fetches it again from nothing.
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Repos kept at once, least recently used dropped first. A few large repos fill a 10 GB /tmp. */
const DEFAULT_MAX_REPOS = 4;
/** Pack files a repo may collect (one per fetch) before the small ones are combined. */
const DEFAULT_MAX_PACKS = 16;

export interface SeedCacheOptions {
  /** Where the repos live. Defaults to a directory in the OS temp dir (/tmp on Lambda). */
  readonly root?: string;
  readonly maxRepos?: number;
  readonly maxPacks?: number;
}

export class SeedCache {
  readonly #root: string;
  readonly #maxRepos: number;
  /** Pack files after which the adapter combines the small ones (git repack --geometric). */
  readonly maxPacks: number;
  /** Each repo's last use, chained: a use of a repo starts after the one before it settles. */
  readonly #tails = new Map<string, Promise<unknown>>();
  /** Directory names, least recently used first. Read from disk on first use: /tmp outlives a runtime restart. */
  #order: string[] | undefined;
  readonly #busy = new Set<string>();

  constructor(options: SeedCacheOptions = {}) {
    this.#root = options.root ?? join(tmpdir(), "factory-seed-cache");
    this.#maxRepos = options.maxRepos ?? DEFAULT_MAX_REPOS;
    this.maxPacks = options.maxPacks ?? DEFAULT_MAX_PACKS;
  }

  /** The repo's directory. A hash of the name, so no repo name reaches a path. */
  dir(repo: string): string {
    return join(this.#root, createHash("sha256").update(repo).digest("hex").slice(0, 32));
  }

  /**
   * Runs `body` with the repo's directory, after any earlier use of the same repo has settled. The directory exists
   * but may be empty: the body tells a kept repo from a new one.
   */
  use<T>(repo: string, body: (dir: string) => Promise<T>): Promise<T> {
    const previous = this.#tails.get(repo) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.#run(repo, body));
    const tail = next.catch(() => {});
    this.#tails.set(repo, tail);
    void tail.then(() => {
      if (this.#tails.get(repo) === tail) this.#tails.delete(repo);
    });
    return next;
  }

  /** Deletes every idle repo but `repo`, to make room for it. */
  async evictOthers(repo: string): Promise<void> {
    const keep = this.dir(repo);
    const order = await this.#load();
    for (const name of [...order]) if (join(this.#root, name) !== keep) await this.#evict(name);
  }

  async #run<T>(repo: string, body: (dir: string) => Promise<T>): Promise<T> {
    const dir = this.dir(repo);
    const name = dir.slice(this.#root.length + 1);
    const order = await this.#load();
    this.#busy.add(name);
    try {
      const at = order.indexOf(name);
      if (at >= 0) order.splice(at, 1);
      order.push(name); // most recently used last
      for (const other of order.slice(0, Math.max(0, order.length - this.#maxRepos))) await this.#evict(other);
      await mkdir(dir, { recursive: true });
      return await body(dir);
    } finally {
      this.#busy.delete(name);
    }
  }

  async #evict(name: string): Promise<void> {
    if (this.#busy.has(name)) return;
    const order = await this.#load();
    const at = order.indexOf(name);
    if (at >= 0) order.splice(at, 1);
    await rm(join(this.#root, name), { recursive: true, force: true });
  }

  async #load(): Promise<string[]> {
    if (this.#order) return this.#order;
    await mkdir(this.#root, { recursive: true });
    const names = await readdir(this.#root);
    const aged = await Promise.all(names.map(async (n) => ({ n, at: (await stat(join(this.#root, n))).mtimeMs })));
    this.#order ??= aged.sort((a, b) => a.at - b.at).map((a) => a.n);
    return this.#order;
  }
}
