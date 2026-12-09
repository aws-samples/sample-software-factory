// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type { CheckResult, ExploreReport, ModelId, ReviewReport, RunnerPort, Task, TicketContent, TicketRef, Trigger } from "../core/index.js";
import type { FakeBundle } from "./fake-github.js";

export interface ObservedStart extends TicketRef {
  readonly runId: string;
  readonly task: Task;
  readonly branch: string;
  readonly triggers: readonly Trigger[];
  readonly headSha?: string;
  readonly checkRecipe?: string;
  readonly model?: ModelId;
  readonly ticketContent?: TicketContent;
}

export interface FakeRunnerOptions {
  /**
   * Where the Runner's checkout comes from: the branch tip at start (or main's tip, for a new branch), as the real
   * Runner's seed holds it.
   */
  readonly branchTip?: (repo: string, branch: string) => string | undefined;
}

/**
 * In-memory stub Runner: every Run produces one fixed commit on top of the branch tip it started from;
 * Verify and review Runs pass unless told otherwise. A rework Run asked to catch up with a base branch that moved
 * makes a merge commit of the branch tip and the base's tip at start, so the branch still only moves forward.
 */
export class FakeRunner implements RunnerPort {
  readonly started: ObservedStart[] = [];
  readonly terminated: string[] = [];
  readonly #checkResults = new Map<string, CheckResult>();
  readonly #reviews = new Map<string, ReviewReport>();
  readonly #exploreReports = new Map<string, ExploreReport>();
  readonly #branchTip: (repo: string, branch: string) => string | undefined;
  readonly #startedFrom = new Map<string, { readonly base?: string; readonly merged?: string }>();

  constructor(options: FakeRunnerOptions = {}) {
    this.#branchTip = options.branchTip ?? (() => undefined);
  }

  /** Test driver: the Check recipe fails when Verify Run `runId` runs it. */
  failChecks(runId: string, summary: string): void {
    this.#checkResults.set(runId, { conclusion: "failure", summary });
  }

  /** Test driver: review Run `runId` asks for changes with these findings. */
  requestChanges(runId: string, findings: readonly string[]): void {
    this.#reviews.set(runId, { verdict: "changes-requested", findings });
  }

  /** Scripts what the explore Run `runId` concludes. */
  reportExplore(runId: string, report: ExploreReport): void {
    this.#exploreReports.set(runId, report);
  }

  /** The commit SHA the stub Run `runId` produces. */
  commitFor(runId: string): string {
    return `commit-${runId}`;
  }

  async start(req: ObservedStart): Promise<void> {
    this.started.push({ ...req });
    const base = this.#branchTip(req.repo, req.branch) ?? this.#branchTip(req.repo, "main");
    const moved = req.triggers.findLast((t) => t.baseMoved !== undefined)?.baseMoved;
    const merged = moved && this.#branchTip(req.repo, moved.base);
    this.#startedFrom.set(req.runId, { ...(base ? { base } : {}), ...(merged ? { merged } : {}) });
  }

  async fetchCommits(runId: string): Promise<FakeBundle> {
    if (!this.started.some((s) => s.runId === runId)) throw new Error(`unknown Run ${runId}`);
    const { base, merged } = this.#startedFrom.get(runId) ?? {};
    const parents = merged === undefined ? undefined : [...(base ? [base] : []), merged];
    return { location: `memory://bundles/${runId}.bundle`, headSha: this.commitFor(runId), ...(base ? { baseSha: base } : {}), ...(parents ? { parents } : {}) };
  }

  async fetchCheckResult(runId: string): Promise<CheckResult> {
    const start = this.started.find((s) => s.runId === runId);
    if (!start) throw new Error(`unknown Run ${runId}`);
    if (start.task !== "verify" || start.checkRecipe === undefined) throw new Error(`Run ${runId} ran no Check recipe`);
    return this.#checkResults.get(runId) ?? { conclusion: "success", summary: "All checks passed." };
  }

  async fetchReview(runId: string): Promise<ReviewReport> {
    const start = this.started.find((s) => s.runId === runId);
    if (!start) throw new Error(`unknown Run ${runId}`);
    if (start.task !== "review") throw new Error(`Run ${runId} is not a review Run`);
    return this.#reviews.get(runId) ?? { verdict: "pass", findings: [] };
  }

  async fetchExploreReport(runId: string): Promise<ExploreReport> {
    const report = this.#exploreReports.get(runId);
    if (!report) throw new Error(`Run ${runId} left no explore report`);
    return report;
  }

  async terminate(runId: string): Promise<void> {
    this.terminated.push(runId);
  }
}
