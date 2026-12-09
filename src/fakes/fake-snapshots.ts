// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type { SnapshotBuild, SnapshotPort } from "../core/index.js";
import type { ClockPort } from "../core/ports.js";

/** In-memory snapshot builds: each build starts at the clock's time and holds main's tip at that moment. */
export class FakeSnapshots implements SnapshotPort {
  readonly builds: { repo: string; mainSha: string; definitionHash: string; at: Date }[] = [];
  #definition = "definition-1";
  readonly #tips = new Map<string, string>();
  readonly #latest = new Map<string, SnapshotBuild>();
  readonly #clock: ClockPort;

  constructor(clock: ClockPort) {
    this.#clock = clock;
  }

  /** Test driver: main moves to `sha`. */
  moveMain(repo: string, sha: string): void {
    this.#tips.set(repo, sha);
  }

  /** Test driver: the Runner image definition changes (a new factory deploy, say). */
  changeDefinition(hash: string): void {
    this.#definition = hash;
  }

  /** Test driver: the latest build recorded no definition, as builds before definitions were recorded. */
  forgetDefinition(repo: string): void {
    const build = this.#latest.get(repo);
    if (!build) return;
    const { definitionHash: _gone, ...rest } = build;
    this.#latest.set(repo, rest);
  }

  /** Test driver: the latest build finishes. */
  finish(repo: string, state: "ready" | "failed" = "ready"): void {
    const build = this.#latest.get(repo);
    if (build) this.#latest.set(repo, { ...build, state });
  }

  async mainTip(repo: string): Promise<string> {
    return this.#tips.get(repo) ?? "main-0";
  }

  async definitionHash(_repo: string): Promise<string> {
    return this.#definition;
  }

  async latestBuild(repo: string): Promise<SnapshotBuild | undefined> {
    return this.#latest.get(repo);
  }

  async build(repo: string): Promise<void> {
    const mainSha = await this.mainTip(repo);
    const at = this.#clock.now();
    const definitionHash = this.#definition;
    this.builds.push({ repo, mainSha, definitionHash, at });
    this.#latest.set(repo, { mainSha, definitionHash, startedAt: at, state: "building" });
  }
}
