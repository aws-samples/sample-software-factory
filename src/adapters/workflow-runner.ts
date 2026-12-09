// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner port as the core sees it on AWS: starting a Run stores its start request with the Run's artifacts and
// puts a "Run started" event on the factory's bus, which starts the generic Run workflow (one execution per Run).
// Before starting, it stores the Run's seed (the repo at the commit the Run starts from, fetched by the factory with a
// read-only token), so the Runner never needs a GitHub credential, even for a private Target repo.
// The Runner leaves its results as artifacts; this adapter reads them back. Nothing here carries a GitHub credential.
import type { ArtifactStore } from "./artifacts.js";
import { runKey } from "./artifacts.js";
import type { SeedSource } from "./github-app/github-app-adapter.js";
import type { Bundle, CheckResult, ExploreReport, ModelId, ReviewReport, RunnerPort, Task, TicketContent, TicketRef, Trigger } from "../core/index.js";

export const EVENT_SOURCE = "software-factory";
export const RUN_STARTED = "Run started";

export interface EventPublisher {
  publish(detailType: string, detail: Readonly<Record<string, unknown>>): Promise<void>;
}

/** What the Runner reads to do its work. Contains no credentials. */
export interface StartRequest extends TicketRef {
  readonly runId: string;
  readonly task: Task;
  readonly branch: string;
  readonly triggers: readonly Trigger[];
  readonly headSha?: string;
  /** The commit in the Run's seed bundle that the Run starts from. Set by `start`. */
  readonly baseSha?: string;
  /** Main's tip in the Run's seed bundle (SEED_MAIN_REF). Set by `start`. */
  readonly mainSha?: string;
  readonly checkRecipe?: string;
  readonly model?: ModelId;
  /** The Ticket an agent Run works on, as its author wrote it. */
  readonly ticketContent?: TicketContent;
  /** The repo's snapshot the Run starts from, and the commit of main it holds. Set by `start` when there is one. */
  readonly snapshot?: Snapshot;
}

/** A built per-repo Runner snapshot: the image version Runs start from, and main's commit baked into it. */
export interface Snapshot {
  readonly imageVersion: string;
  readonly mainSha: string;
}

/** Which snapshot new Runs of a repo start from, if any. Seeds are then cut as a delta against its commit. */
export interface SnapshotSource {
  current(repo: string): Promise<Snapshot | undefined>;
}

/** What a Runner leaves behind. Only the field for the Run's Task is set. */
export interface RunResult {
  /** Its commits are in the Run's `commits.bundle` artifact. */
  readonly commits?: { readonly headSha: string; readonly baseSha?: string };
  readonly check?: CheckResult;
  readonly review?: ReviewReport;
  readonly explore?: ExploreReport;
}

export const START_ARTIFACT = "start.json";
export const RESULT_ARTIFACT = "result.json";
export const BUNDLE_ARTIFACT = "commits.bundle";
export const SEED_ARTIFACT = "seed.bundle";

const SHA = /^[0-9a-f]{40}$/;

export class WorkflowRunner implements RunnerPort {
  readonly #artifacts: ArtifactStore;
  readonly #events: EventPublisher;
  readonly #seeds: SeedSource;

  readonly #snapshots: SnapshotSource | undefined;
  readonly #terminate: ((runId: string) => Promise<void>) | undefined;

  constructor(options: {
    artifacts: ArtifactStore;
    events: EventPublisher;
    seeds: SeedSource;
    /** Where Runs start from. Without it (the stub Runner) every seed carries the full history. */
    snapshots?: SnapshotSource;
    /** Stops a Run's Runner (for Runs the workflow didn't end itself, such as swept ones). */
    terminate?: (runId: string) => Promise<void>;
  }) {
    this.#artifacts = options.artifacts;
    this.#events = options.events;
    this.#seeds = options.seeds;
    this.#snapshots = options.snapshots;
    this.#terminate = options.terminate;
  }

  async start(req: StartRequest): Promise<void> {
    // The snapshot holds main as of its build; the seed carries only what's newer (the branch's and main's new commits).
    const snapshot = await this.#snapshots?.current(req.repo);
    const seed = await this.#seeds.fetchSeed({ repo: req.repo, branch: req.branch, ...(snapshot ? { since: snapshot.mainSha } : {}) });
    await this.#artifacts.put(runKey(req.runId, SEED_ARTIFACT), seed.bytes);
    const start: StartRequest = { ...req, baseSha: seed.baseSha, mainSha: seed.mainSha, ...(snapshot ? { snapshot } : {}) };
    await this.#artifacts.put(runKey(req.runId, START_ARTIFACT), JSON.stringify(start));
    // The event names only the Run; everything else stays in the artifact, out of Step Functions history.
    await this.#events.publish(RUN_STARTED, { runId: req.runId });
  }

  async fetchCommits(runId: string): Promise<Bundle> {
    const commits = (await this.#result(runId)).commits;
    if (!commits || !SHA.test(commits.headSha) || (commits.baseSha !== undefined && !SHA.test(commits.baseSha))) throw new Error(`Run ${runId} left no commits`);
    // The location is the factory's own, not one the Runner chose.
    return { location: this.#artifacts.location(runKey(runId, BUNDLE_ARTIFACT)), headSha: commits.headSha, ...(commits.baseSha ? { baseSha: commits.baseSha } : {}) };
  }

  async fetchCheckResult(runId: string): Promise<CheckResult> {
    const check = (await this.#result(runId)).check;
    if (!check || (check.conclusion !== "success" && check.conclusion !== "failure")) throw new Error(`Run ${runId} left no check result`);
    return { conclusion: check.conclusion, summary: String(check.summary) };
  }

  async fetchReview(runId: string): Promise<ReviewReport> {
    const review = (await this.#result(runId)).review;
    if (!review || (review.verdict !== "pass" && review.verdict !== "changes-requested")) throw new Error(`Run ${runId} left no review`);
    return { verdict: review.verdict, findings: (review.findings ?? []).map(String) };
  }

  async fetchExploreReport(runId: string): Promise<ExploreReport> {
    const explore = (await this.#result(runId)).explore;
    if (!explore) throw new Error(`Run ${runId} left no explore report`);
    return explore;
  }

  /** The stub Runner ends with its Lambda invocation, so without a terminator there is nothing left to stop. */
  async terminate(runId: string): Promise<void> {
    await this.#terminate?.(runId);
  }

  async #result(runId: string): Promise<RunResult> {
    const body = await this.#artifacts.get(runKey(runId, RESULT_ARTIFACT));
    if (!body) throw new Error(`Run ${runId} left no result`);
    return JSON.parse(Buffer.from(body).toString("utf8")) as RunResult;
  }
}
