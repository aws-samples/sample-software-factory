// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Lambda MicroVM Runner (ADR-0005), behind the RunnerBackend the Run workflow drives.
//
// Each Run gets a fresh MicroVM started from its Target repo's snapshot (the version WorkflowRunner recorded), with
// its Task's execution role, egress only through the factory's Network Connector, and no GitHub credential anywhere.
// The factory drives it from outside, one agentd job at a time, and keeps its progress in the Run's artifacts:
//   boot -> prepare (seed the checkout) -> work (the agent, or the Check recipe) -> deliver (bundle) | report -> done
// Every outcome is observed from outside the Runner (#3 security review, finding 5): Verify's result is the Check
// recipe's exit status as agentd reports it to the factory; a bundle's head is read from the bundle the factory
// received; a report is read out by the factory. Nothing in the VM holds a task token or can conclude a Run, and the
// Runner's only way to hand anything back is a presigned PUT URL for one key, minted when its work is done.
import { randomBytes } from "node:crypto";
import type { ArtifactStore } from "../artifacts.js";
import { runKey } from "../artifacts.js";
import { bundleHeads, bundlePrerequisites } from "../git.js";
import type { PresignedUrls } from "../presigned-urls.js";
import type { RunnerBackend, RunnerProgress } from "../runner-backend.js";
import { BUNDLE_ARTIFACT, RESULT_ARTIFACT, SEED_ARTIFACT, START_ARTIFACT, type RunResult, type StartRequest } from "../workflow-runner.js";
import type { AgentTask, CheckResult, ExploreReport, ModelId, ReviewReport, Task } from "../../core/index.js";
import { AGENTD_PORT, AgentdClient, AgentdJobNotSeen, type AgentdConnection, type JobRequest, type JobStatus } from "./agentd-client.js";
import type { MicrovmControl } from "./control.js";
import { AGENT_RUN_LIMITS, AGENTD_JOB_GRACE_SECONDS, CHECK_SETTLE_INTERVAL_MS, CHECK_SETTLE_SECONDS, IDLE_POLICY, MICROVM_MAX_DURATION_SECONDS, RUN_BUDGET_SECONDS, RUNNER_BOOT_TIMEOUT_SECONDS, RUNNER_URL_TTL_SECONDS } from "./limits.js";
import { promptFor } from "./prompts.js";
import { redactPresignedUrls, type RunnerLogSink } from "./runner-logs.js";

/** The Runner's own bookkeeping for a Run, stored with its artifacts (never in Step Functions state). */
export const RUNNER_STATE_ARTIFACT = "runner.json";

type Phase = "boot" | "prepare" | "work" | "deliver" | "report" | "done";

interface RunnerState {
  readonly microvmId: string;
  readonly endpoint: string;
  readonly launchedAt: string;
  readonly jobToken: string;
  readonly phase: Phase;
  readonly jobId?: string;
  /** When the factory started `jobId`, on the Run's clock: agentd may not show a job it just took for a moment (#32). */
  readonly jobStartedAt?: string;
  readonly check?: CheckResult;
  readonly report?: unknown;
}

/**
 * What runs as the agent: Claude Code, the stub agent (a fixed commit for implement and rework, nothing else), or the
 * load-test stub (#19), which also passes every review and hands every explore to implement, so a load test can reach
 * the merge with no Bedrock spend. Only ever deploy `load-stub` for a load test: its reviews judge nothing.
 */
export type AgentMode = "stub" | "load-stub" | "claude-code";

export interface MicrovmRunnerConfig {
  /** The repo's snapshot image. The version comes from the Run's start request. */
  readonly imageArn: (repo: string) => string;
  /** One execution role per Task; Verify's has no Bedrock access. */
  readonly executionRoleArn: (task: Task) => string;
  /** The egress Network Connector (DNS Firewall allow-list); the MicroVM gets no other egress. */
  readonly egressConnectorArn: string;
  /** Ingress: Lambda's managed HTTP ingress, behind JWE tokens, only. */
  readonly ingressConnectorArns: readonly string[];
  readonly logGroup?: string;
  readonly agent: AgentMode;
  /**
   * The application inference profile for a Task on a model, for Claude Code: each Task has its own profile per model
   * it may run on, and its execution role may invoke only those.
   */
  readonly modelArn?: (task: Task, model: ModelId | undefined) => string | undefined;
  /** The region the inference profiles are in, for Claude Code's Bedrock client. */
  readonly region?: string;
  /** Where the image keeps the Runner's scripts. */
  readonly bin?: string;
  readonly runBudgetSeconds?: number;
}

export interface MicrovmRunnerOptions {
  readonly artifacts: ArtifactStore;
  readonly urls: PresignedUrls;
  readonly control: MicrovmControl;
  readonly config: MicrovmRunnerConfig;
  readonly agentd?: AgentdClient;
  /** Where each finished job's stdout and stderr go, for debugging. Never read for a Run's outcome. */
  readonly logs?: RunnerLogSink;
  readonly now?: () => Date;
  /** How long a check may stay to watch short phases, and how often it looks (#23). Defaults to the limits. */
  readonly settle?: { readonly seconds: number; readonly intervalMs: number };
}

const SUMMARY_LIMIT = 4000;
const GONE = new Set(["TERMINATED", "TERMINATING", "FAILED", "SUSPENDED", "SUSPENDING"]);

export class MicrovmRunner implements RunnerBackend {
  readonly #artifacts: ArtifactStore;
  readonly #urls: PresignedUrls;
  readonly #control: MicrovmControl;
  readonly #config: MicrovmRunnerConfig;
  readonly #agentd: AgentdClient;
  readonly #now: () => Date;
  readonly #bin: string;
  readonly #logs: RunnerLogSink | undefined;
  readonly #settle: { readonly seconds: number; readonly intervalMs: number };
  /** Real elapsed time, for the settle window only; `now` is the Run's clock for its budgets. */
  readonly #clock = () => performance.now();

  constructor(options: MicrovmRunnerOptions) {
    this.#logs = options.logs;
    this.#settle = options.settle ?? { seconds: CHECK_SETTLE_SECONDS, intervalMs: CHECK_SETTLE_INTERVAL_MS };
    this.#artifacts = options.artifacts;
    this.#urls = options.urls;
    this.#control = options.control;
    this.#config = options.config;
    this.#agentd = options.agentd ?? new AgentdClient();
    this.#now = options.now ?? (() => new Date());
    this.#bin = options.config.bin ?? "/opt/factory";
  }

  async start(runId: string): Promise<void> {
    if (await this.#state(runId)) return; // a repeated start: the Run already has its MicroVM
    const start = await this.#start(runId);
    this.#checkRunnable(start);
    const snapshot = start.snapshot;
    if (!snapshot) throw new Error(`Run ${runId}: ${start.repo} has no Runner snapshot yet`);

    // The job token reaches agentd only through the /run hook. It is the Run's, and stays out of everything else.
    const jobToken = randomBytes(32).toString("base64url");
    const vm = await this.#control.run({
      imageIdentifier: this.#config.imageArn(start.repo),
      imageVersion: snapshot.imageVersion,
      executionRoleArn: this.#config.executionRoleArn(start.task),
      egressNetworkConnectors: [this.#config.egressConnectorArn],
      ingressNetworkConnectors: [...this.#config.ingressConnectorArns],
      idlePolicy: { ...IDLE_POLICY },
      maximumDurationInSeconds: MICROVM_MAX_DURATION_SECONDS,
      runHookPayload: JSON.stringify({ jobToken }),
      clientToken: runId,
      ...(this.#config.logGroup ? { logging: { cloudWatch: { logGroup: this.#config.logGroup } } } : {}),
    });
    await this.#save(runId, { microvmId: vm.microvmId, endpoint: vm.endpoint, launchedAt: this.#now().toISOString(), jobToken, phase: "boot" });
  }

  /**
   * Observes the Run and moves it on through as many phases as it can. A check stays, up to the settle window, to
   * watch the Runner boot and every job it starts itself, so the short phases run back to back instead of costing a
   * workflow wait each (#23). A job that was already running when the check began is looked at once.
   */
  async check(runId: string): Promise<RunnerProgress> {
    let state = await this.#state(runId);
    if (!state) throw new Error(`Run ${runId} has no Runner`);
    if (state.phase === "done") return { done: true };
    const start = await this.#start(runId);
    const settleUntil = this.#clock() + this.#settle.seconds * 1000;
    // One endpoint token per check: the MicroVM and its job token never change during a Run.
    let connection: Promise<AgentdConnection> | undefined;
    const vmState = state;
    const connect = () => (connection ??= this.#connect(vmState));
    let watching = state.phase === "boot";
    for (;;) {
      const step = await this.#observe(runId, state, start, connect);
      if (step === "done") return { done: true };
      if (step !== "running") {
        state = step;
        watching = true;
        continue;
      }
      if (!watching || this.#clock() >= settleUntil) return { done: false };
      await new Promise((r) => setTimeout(r, this.#settle.intervalMs));
    }
  }

  /** One look at the Run: "running" if nothing changed, the new state if a phase began, or "done". */
  async #observe(runId: string, state: RunnerState, start: StartRequest, connect: () => Promise<AgentdConnection>): Promise<RunnerState | "running" | "done"> {
    const elapsed = (this.#now().getTime() - Date.parse(state.launchedAt)) / 1000;
    if (elapsed > (this.#config.runBudgetSeconds ?? RUN_BUDGET_SECONDS)) {
      await this.#control.terminate(state.microvmId);
      throw new Error(`Run ${runId} ran out of time after ${Math.round(elapsed)} s`);
    }
    const vm = await this.#control.get(state.microvmId);
    if (GONE.has(vm.state)) throw new Error(`Run ${runId}'s MicroVM is ${vm.state}${vm.stateReason ? `: ${vm.stateReason}` : ""}`);

    if (state.phase === "boot") {
      const ready = vm.state === "RUNNING" && (await this.#agentd.health(await connect())).ready;
      if (!ready) {
        if (elapsed <= RUNNER_BOOT_TIMEOUT_SECONDS) return "running";
        await this.#control.terminate(state.microvmId);
        throw new Error(`Run ${runId}'s Runner never became ready in ${Math.round(elapsed)} s (MicroVM ${vm.state})`);
      }
      return this.#next(runId, state, await connect(), "prepare", await this.#prepareJob(runId, start));
    }

    const conn = await connect();
    const job = await this.#job(conn, state);
    if (job === "not seen" || job.state !== "done") return "running";
    await this.#log(runId, state.phase, job);
    const failed = (what: string) => new Error(`Run ${runId}: ${what} exited ${job.exitCode}: ${tail(`${job.stderr}\n${job.stdout}`, 1000)}`);

    switch (state.phase) {
      case "prepare":
        if (job.exitCode !== 0) throw failed("preparing the checkout");
        return this.#next(runId, state, conn, "work", start.task === "verify" ? this.#checkJob(start) : this.#agentJob(start));
      case "work":
        if (start.task === "verify") {
          // The result is the Check recipe's exit status, as agentd saw it. Nothing the recipe wrote decides it.
          const conclusion = job.exitCode === 0 ? "success" : "failure";
          const summary = `The Check recipe exited ${job.exitCode ?? "abnormally"}.\n\n${tail(`${job.stdout}\n${job.stderr}`.trim(), SUMMARY_LIMIT)}`;
          await this.#save(runId, { ...state, phase: "done", check: { conclusion, summary } });
          return "done";
        }
        if (job.exitCode !== 0) throw failed(`the ${start.task} agent`);
        if (start.task === "implement" || start.task === "rework") return this.#next(runId, state, conn, "deliver", await this.#deliverJob(runId, start));
        return this.#next(runId, state, conn, "report", { cmd: `cat "$FACTORY_WORKSPACE/out/report.json"`, as: "agent", timeoutSec: 60 });
      case "deliver":
        if (job.exitCode !== 0) throw failed("delivering the bundle");
        await this.#save(runId, { ...state, phase: "done" });
        return "done";
      case "report": {
        if (job.exitCode !== 0) throw failed("reading the report");
        let report: unknown;
        try {
          report = JSON.parse(job.stdout);
        } catch {
          throw new Error(`Run ${runId} left a report that isn't JSON`);
        }
        await this.#save(runId, { ...state, phase: "done", report });
        return "done";
      }
      case "done":
        return "done";
    }
  }

  async collect(runId: string): Promise<void> {
    const state = await this.#state(runId);
    if (state?.phase !== "done") throw new Error(`Run ${runId} hasn't finished`);
    const start = await this.#start(runId);
    let result: RunResult;
    switch (start.task) {
      case "verify":
        result = { check: state.check! };
        break;
      case "implement":
      case "rework": {
        // The head is what the bundle the factory received holds, not anything the Runner said.
        const bytes = await this.#artifacts.get(runKey(runId, BUNDLE_ARTIFACT));
        if (!bytes) throw new Error(`Run ${runId} delivered no bundle`);
        const heads = bundleHeads(bytes);
        if (heads.length !== 1) throw new Error(`Run ${runId}'s bundle holds ${heads.length} refs, not one`);
        if (start.baseSha && !bundlePrerequisites(bytes).includes(start.baseSha)) throw new Error(`Run ${runId}'s bundle doesn't build on ${start.baseSha}`);
        result = { commits: { headSha: heads[0]![0], ...(start.baseSha ? { baseSha: start.baseSha } : {}) } };
        break;
      }
      case "review":
        result = { review: reviewReport(runId, state.report) };
        break;
      case "explore":
        result = { explore: exploreReport(runId, state.report) };
        break;
    }
    await this.#artifacts.put(runKey(runId, RESULT_ARTIFACT), JSON.stringify(result));
  }

  async terminate(runId: string): Promise<void> {
    await terminateMicrovmRun(this.#artifacts, this.#control, runId);
  }

  /** Logging is for people: a failed write is reported, and never changes the Run. */
  async #log(runId: string, phase: Phase, job: { exitCode: number | null; stdout: string; stderr: string }): Promise<void> {
    if (!this.#logs) return;
    try {
      await this.#logs.write(runId, { phase, exitCode: job.exitCode, stdout: redactPresignedUrls(job.stdout), stderr: redactPresignedUrls(job.stderr) });
    } catch (err) {
      console.error(JSON.stringify({ event: "runner-log-write-failed", runId, phase, error: String(err) }));
    }
  }

  #checkRunnable(start: StartRequest): void {
    if (start.task === "verify") {
      if (start.checkRecipe === undefined || !start.headSha) throw new Error(`Run ${start.runId}: Verify needs a commit and a Check recipe`);
      return;
    }
    // Review judges exactly the commit Verify passed, the one its verdict is posted on and the merge would land (#36).
    if (start.task === "review" && !start.headSha) throw new Error(`Run ${start.runId}: review needs the commit Verify passed`);
    if (this.#config.agent === "stub" && start.task !== "implement" && start.task !== "rework") throw new Error(`the stub agent does not do ${start.task} Runs`);
    if (this.#config.agent === "load-stub") return;
    if (this.#config.agent === "claude-code" && !this.#config.modelArn?.(start.task, start.model)) {
      throw new Error(`Run ${start.runId}: no inference profile for ${start.task}${start.model ? ` on ${start.model}` : " (the Run names no model)"}`);
    }
  }

  async #prepareJob(runId: string, start: StartRequest): Promise<JobRequest> {
    const seed = await this.#artifacts.get(runKey(runId, SEED_ARTIFACT));
    const seedUrl = seed && seed.length > 0 ? await this.#urls.get(runKey(runId, SEED_ARTIFACT), RUNNER_URL_TTL_SECONDS) : "";
    // Verify and review check out the PR head they were asked about, never the branch tip as seeded: someone may have
    // pushed since, and the review's verdict and the merge both apply to `headSha` (#36). If a force push took that
    // commit off the branch, the seed doesn't hold it, and prepare fails the Run rather than judge something else.
    const checkout = start.task === "verify" || start.task === "review" ? start.headSha! : start.baseSha!;
    return {
      cmd: `"$FACTORY_BIN/prepare.sh"`,
      as: "agent",
      env: { SEED_URL: seedUrl, BASE_SHA: start.baseSha!, MAIN_SHA: start.mainSha!, BRANCH: start.branch, CHECKOUT: checkout },
      timeoutSec: 600,
    };
  }

  #checkJob(start: StartRequest): JobRequest {
    // The recipe arrives in the environment and runs from a temp file, so it can't read itself from stdin. It gets
    // Docker, like agent jobs (#15).
    return {
      cmd: 'f="$(mktemp)"; printf "%s" "$FACTORY_CHECK_RECIPE" > "$f"; unset FACTORY_CHECK_RECIPE; exec bash "$f"',
      as: "agent",
      env: { FACTORY_CHECK_RECIPE: start.checkRecipe! },
      timeoutSec: this.#config.runBudgetSeconds ?? RUN_BUDGET_SECONDS,
    };
  }

  /** Every agent Run is bounded by its Task's turn limit and timeout, and the Run budget behind them. */
  #agentJob(start: StartRequest): JobRequest {
    const budget = this.#config.runBudgetSeconds ?? RUN_BUDGET_SECONDS;
    if (this.#config.agent !== "claude-code") {
      const env = this.#config.agent === "load-stub" ? { FACTORY_STUB_REPORTS: "1" } : {};
      return { cmd: `node "$FACTORY_BIN/stub-agent.mjs"`, as: "agent", stdin: JSON.stringify(start), env, timeoutSec: budget };
    }
    const limits = AGENT_RUN_LIMITS[start.task as AgentTask];
    return {
      cmd: `"$FACTORY_BIN/agent.sh"`,
      as: "agent",
      stdin: promptFor(start),
      env: {
        MODEL_ARN: this.#config.modelArn!(start.task, start.model)!,
        MAX_TURNS: String(limits.maxTurns),
        AWS_REGION: this.#config.region ?? "us-west-2",
        // The base branch's tip as seeded: agent.sh reads the repo's guidance from it, never from the branch under work.
        MAIN_SHA: start.mainSha!,
      },
      timeoutSec: Math.min(limits.timeoutSeconds, budget),
    };
  }

  /** The bundle's URL is minted only now, when the work is done, so it lives minutes, for one key. */
  async #deliverJob(runId: string, start: StartRequest): Promise<JobRequest> {
    const bundleUrl = await this.#urls.put(runKey(runId, BUNDLE_ARTIFACT), RUNNER_URL_TTL_SECONDS);
    return { cmd: `"$FACTORY_BIN/deliver.sh"`, as: "agent", env: { BUNDLE_URL: bundleUrl, BASE_SHA: start.baseSha!, MAIN_SHA: start.mainSha! }, timeoutSec: 600 };
  }

  /**
   * Looks at the phase's job. A job agentd can't show yet, within the grace period after the factory started it, is
   * "not seen": the check looks again while it settles, or the next check does (#32). Past the grace period, it fails.
   */
  async #job(conn: AgentdConnection, state: RunnerState): Promise<JobStatus | "not seen"> {
    try {
      return await this.#agentd.job(conn, state.jobId!);
    } catch (err) {
      if (!(err instanceof AgentdJobNotSeen) || !state.jobStartedAt) throw err;
      const since = (this.#now().getTime() - Date.parse(state.jobStartedAt)) / 1000;
      if (since > AGENTD_JOB_GRACE_SECONDS) throw err;
      return "not seen";
    }
  }

  async #next(runId: string, state: RunnerState, conn: AgentdConnection, phase: Phase, job: JobRequest): Promise<RunnerState> {
    const jobId = await this.#agentd.startJob(conn, job);
    const next = { ...state, phase, jobId, jobStartedAt: this.#now().toISOString() };
    await this.#save(runId, next);
    return next;
  }

  async #connect(state: RunnerState): Promise<AgentdConnection> {
    return { endpoint: state.endpoint, proxyToken: await this.#control.authToken(state.microvmId, AGENTD_PORT, 5), jobToken: state.jobToken };
  }

  async #start(runId: string): Promise<StartRequest> {
    const body = await this.#artifacts.get(runKey(runId, START_ARTIFACT));
    if (!body) throw new Error(`no start request for Run ${runId}`);
    return JSON.parse(Buffer.from(body).toString("utf8")) as StartRequest;
  }

  async #state(runId: string): Promise<RunnerState | undefined> {
    const body = await this.#artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT));
    return body ? (JSON.parse(Buffer.from(body).toString("utf8")) as RunnerState) : undefined;
  }

  async #save(runId: string, state: RunnerState): Promise<void> {
    await this.#artifacts.put(runKey(runId, RUNNER_STATE_ARTIFACT), JSON.stringify(state));
  }
}

/** Terminates a Run's MicroVM, if it has one. Needs only the Run's artifacts, so the core can call it for swept Runs. */
export async function terminateMicrovmRun(artifacts: ArtifactStore, control: MicrovmControl, runId: string): Promise<void> {
  const body = await artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT));
  if (!body) return;
  const { microvmId } = JSON.parse(Buffer.from(body).toString("utf8")) as RunnerState;
  await control.terminate(microvmId);
}

function tail(text: string, limit: number): string {
  return text.length > limit ? `...${text.slice(-limit)}` : text;
}

function reviewReport(runId: string, raw: unknown): ReviewReport {
  const r = raw as { verdict?: unknown; findings?: unknown } | undefined;
  if (r?.verdict !== "pass" && r?.verdict !== "changes-requested") throw new Error(`Run ${runId} left no review verdict`);
  return { verdict: r.verdict, findings: Array.isArray(r.findings) ? r.findings.map(String) : [] };
}

function exploreReport(runId: string, raw: unknown): ExploreReport {
  const r = raw as { findings?: unknown; next?: unknown; reason?: unknown } | undefined;
  if (typeof r?.findings !== "string") throw new Error(`Run ${runId} left no explore findings`);
  if (r.next === "implement") return { findings: r.findings, next: "implement" };
  if (r.next === "escalate") return { findings: r.findings, next: "escalate", reason: String(r.reason ?? "") };
  throw new Error(`Run ${runId}'s explore report says neither implement nor escalate`);
}
