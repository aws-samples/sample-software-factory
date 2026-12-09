// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A discrete-event simulation of the factory (#19): the real factory core, on the in-memory fakes, driven by a
// simulated clock. Tickets arrive, the core polls every minute as deployed, and each Run the core starts finishes after
// a duration drawn from what live Runs took. Nothing here reimplements the core's rules: Claims, the cap and queue,
// Handoffs, Escalation and the fast-forward merge race are the core's own. Only the outside world is simulated: how
// long Runs take, how often Verify fails or review asks for changes, and the GitHub requests each port call costs.
import { STEP_PERMISSIONS } from "../../src/adapters/github-app/github-app-adapter.js";
import { isWriteDeferred, pacedGitHub, WRITE_DEFERRED_EVENT, WRITE_PACED_EVENT, type PacerLogEntry } from "../../src/adapters/github-app/paced-github.js";
import type { RunOutcomeLogEntry } from "../../src/adapters/run-outcome-log.js";
import { createFactoryCore, DEFAULT_HOURLY_WRITE_BUDGET, defineTargetRepos, type QueueOrder } from "../../src/core/index.js";
import type { GitHubPort, Task } from "../../src/core/ports.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";
import type { CallEntry, LoadReportInput, TicketFacts } from "../load/report-lib.js";

/** The simulated Target repos: `factory-org/sim-1` and so on. */
export const simRepo = (i: number) => `factory-org/sim-${i + 1}`;
const AUTHOR = "operator";
const T0 = Date.parse("2026-12-10T12:00:00Z");

/** A Run's work time: a log-normal with this median and 90th percentile, in seconds. */
export interface Duration {
  readonly p50Sec: number;
  readonly p90Sec: number;
}

/** Work time per Task, from live Runs to 2026-12-08 (`docs/research/findings.md`, Calibration). */
export const LIVE_DURATIONS: Readonly<Record<Task, Duration>> = {
  explore: { p50Sec: 190, p90Sec: 250 },
  implement: { p50Sec: 197, p90Sec: 406 },
  verify: { p50Sec: 97, p90Sec: 159 },
  review: { p50Sec: 175, p90Sec: 230 },
  rework: { p50Sec: 190, p90Sec: 290 },
};

export interface SimConfig {
  readonly tickets: number;
  /** Target repos the Tickets are spread over, round robin. Each is Autonomous with the full cap as its share. */
  readonly repos?: number;
  /** Tickets per hour, evenly spaced. Unset: a burst, one Ticket every `burstIntervalSec` (the load driver's pace). */
  readonly arrivalPerHour?: number;
  readonly burstIntervalSec?: number;
  /** The global concurrency cap. */
  readonly cap: number;
  /** Which Task a Ticket starts at: `implement` (filed with `agent:implement`) or `explore`. */
  readonly startTask?: "implement" | "explore";
  /** Chance that a Verify Run fails, and that a review Run asks for changes, each costing a rework round. */
  readonly verifyFailRate?: number;
  readonly reviewChangesRate?: number;
  readonly durations?: Partial<Record<Task, Duration>>;
  /** Slot to Runner alive (MicroVM start from snapshot, plus the workflow's first check). */
  readonly runnerStartSec?: number;
  readonly maxRunsPerTicket?: number;
  readonly seed?: number;
  /** Stop after this much simulated time, even if work remains. */
  readonly maxHours?: number;
  /** The order the core gives freed slots to queued Runs. Default the core's: `stage` (ADR-0009). */
  readonly queueOrder?: QueueOrder;
  /**
   * Groups of Ticket numbers whose PRs all edit the same file, as phase B's four Tickets that edit `app/lib/utils.ts`
   * do (#30). Every implement or rework Run of a Ticket in a group writes its own version of the group's file, so once
   * one of them merges, the lane's merge of `main` into each of the others conflicts. Other Tickets never conflict.
   */
  readonly conflictGroups?: readonly (readonly number[])[];
  /**
   * The paced writer and admission against the hourly write budget, as deployed (ADR-0011). Each core invocation gets
   * its own paced port, as each Lambda does; invocations sleeping on a send time interleave on the simulated clock; a
   * deferred runFinished is retried as the Run workflow retries it, jittered, heartbeating first. Unset: neither.
   */
  readonly writeBudget?: { readonly hourlyBudget?: number; readonly spacingMs?: number; readonly admissionHorizonMs?: number };
}

/** What the paced writer did over a simulation. */
export interface PacerStats {
  /** Writes that waited for their send time, and how long. */
  readonly paced: number;
  readonly waitMsTotal: number;
  readonly waitMsMax: number;
  /** Writes deferred, by why. */
  readonly deferred: Readonly<Record<string, number>>;
  /** runFinished retries the Run workflow made after a deferral. */
  readonly retries: number;
}

export interface SimResult {
  /** The same shape the live load report takes, so both are reported the same way. */
  readonly report: LoadReportInput;
  /** Tickets that hadn't reached a final state when the simulation stopped. */
  readonly unfinished: number;
  readonly simulatedMs: number;
  /** Runs the merge lane raised: its Verify Runs (ADR-0008). */
  readonly laneRunIds: ReadonlySet<string>;
  /** Set when the simulation paced writes (`writeBudget`). */
  readonly pacer?: PacerStats;
}

/**
 * GitHub requests each port step makes for one repo, as the GitHub App adapter makes them (see its code): most steps
 * are one request; listActivity reads issues, issue events and comments (one page each at this scale) for every
 * Target repo; marking a PR ready reads the PR, then sends a GraphQL mutation; a push is an ls-remote, a fetch and
 * the push. Token requests (#25) come on top: see `countingGitHub`.
 */
const REQUESTS: Partial<Record<keyof GitHubPort, readonly { method: string; write: boolean }[]>> = {
  listActivity: [{ method: "GET", write: false }, { method: "GET", write: false }, { method: "GET", write: false }],
  markPullRequestReady: [{ method: "GET", write: false }, { method: "POST", write: true }],
  pushBundle: [{ method: "git ls-remote", write: false }, { method: "git fetch", write: false }, { method: "git push", write: true }],
};

export async function simulate(config: SimConfig): Promise<SimResult> {
  const rng = mulberry32(config.seed ?? 1);
  const durations = { ...LIVE_DURATIONS, ...config.durations };
  const startSec = config.runnerStartSec ?? 5;
  const clock = new FakeClock(new Date(T0));
  const fake = new FakeGitHub(clock);
  const repos = Array.from({ length: config.repos ?? 1 }, (_, i) => simRepo(i));
  for (const repo of repos) {
    fake.addCollaborator(repo, AUTHOR);
    fake.setFile({ repo, ref: "main", path: ".factory/check.sh", content: "npm test" });
    fake.pushAsHuman({ repo, branch: "main", sha: `${repo}:main-0` });
  }
  const runner = new FakeRunner({ branchTip: (repo, branch) => fake.branchHead(repo, branch) });
  const ledger = new FakeLedger();
  const calls: CallEntry[] = [];
  const lookedUp = new Set<string>(); // the installation lookups of the current core invocation
  const github = countingGitHub(fake, clock, calls, repos, lookedUp);
  const budget = config.writeBudget ? (config.writeBudget.hourlyBudget ?? DEFAULT_HOURLY_WRITE_BUDGET) : undefined;
  const options = {
    maxConcurrentRuns: config.cap,
    targets: defineTargetRepos(repos.map((repo) => ({ repo, autonomous: true }))),
    ...(config.maxRunsPerTicket ? { maxRunsPerTicket: config.maxRunsPerTicket } : {}),
    ...(config.queueOrder ? { queueOrder: config.queueOrder } : {}),
    ...(budget === undefined ? {} : { hourlyWriteBudget: budget }),
    ...(config.writeBudget?.admissionHorizonMs === undefined ? {} : { admissionHorizonMs: config.writeBudget.admissionHorizonMs }),
  };
  const stats = { paced: 0, waitMsTotal: 0, waitMsMax: 0, deferred: {} as Record<string, number>, retries: 0 };
  const onPacer = (e: PacerLogEntry) => {
    if (e.event === WRITE_PACED_EVENT) {
      stats.paced++;
      stats.waitMsTotal += e.waitMs;
      stats.waitMsMax = Math.max(stats.waitMsMax, e.waitMs);
    }
    if (e.event === WRITE_DEFERRED_EVENT) stats.deferred[e.reason] = (stats.deferred[e.reason] ?? 0) + 1;
  };
  // A sleep on the simulated clock: the invocation resumes when the event queue reaches its send time.
  const sleep = (ms: number) => new Promise<void>((resolve) => schedule(clock.now().getTime() + ms, async () => resolve()));
  /** The core as one invocation sees it: with the paced writer, a fresh paced port each time, as each Lambda builds. */
  const coreFor = (action: "runFinished" | "other") =>
    createFactoryCore(
      {
        github: budget === undefined ? github : pacedGitHub(github, { ledger, clock, deferFirstWrite: action === "runFinished", hourlyBudget: budget, sleep, log: onPacer, ...(config.writeBudget?.spacingMs === undefined ? {} : { spacingMs: config.writeBudget.spacingMs }) }),
        runner,
        ledger,
        clock,
      },
      options,
    );
  const core = coreFor("other");

  // --- the event queue ---
  type Event = { at: number; seq: number; run: () => Promise<void> };
  const queue: Event[] = [];
  let seq = 0;
  const schedule = (at: number, run: () => Promise<void>) => {
    const e = { at, seq: seq++, run };
    let lo = 0;
    let hi = queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const q = queue[mid]!;
      if (q.at < e.at || (q.at === e.at && q.seq < e.seq)) lo = mid + 1;
      else hi = mid;
    }
    queue.splice(lo, 0, e);
  };

  // --- Tickets arrive ---
  const tickets: { repo: string; number: number; createdAt: Date }[] = [];
  const spacingMs = config.arrivalPerHour ? 3_600_000 / config.arrivalPerHour : (config.burstIntervalSec ?? 3) * 1000;
  for (let i = 0; i < config.tickets; i++) {
    const at = T0 + i * spacingMs;
    const number = i + 1;
    const repo = repos[i % repos.length]!;
    schedule(at, async () => {
      const labels = (config.startTask ?? "implement") === "implement" ? ["agent:implement"] : [];
      fake.fileTicket({ repo, number, title: `Ticket ${number}`, author: AUTHOR, at: clock.now(), labels });
      tickets.push({ repo, number, createdAt: clock.now() });
    });
  }

  // --- Runs the core starts finish after their simulated duration ---
  const sharedFile = new Map((config.conflictGroups ?? []).flatMap((group, g) => group.map((ticket) => [ticket, `src/shared-${g + 1}.ts`] as const)));
  let seen = 0;
  let inFlight = 0;
  const watchStarts = () => {
    for (; seen < runner.started.length; seen++) {
      const start = runner.started[seen]!;
      const path = sharedFile.get(start.ticket);
      if (path && (start.task === "implement" || start.task === "rework")) {
        // The Run's commit holds this Ticket's version of the shared file. A rework that merges main in (a conflict)
        // resolves on top of main's tip, so it conflicts again only if main changes the file once more.
        const moved = start.triggers.some((t) => t.baseMoved);
        const parent = (moved ? undefined : fake.branchHead(start.repo, start.branch)) ?? fake.branchHead(start.repo, "main");
        fake.defineCommit({ repo: start.repo, sha: runner.commitFor(start.runId), files: { [path]: `Ticket ${start.ticket}, ${start.runId}` }, ...(parent ? { parent } : {}) });
      }
      if (start.task === "explore") runner.reportExplore(start.runId, { findings: "Simulated findings.", next: "implement" });
      if (start.task === "verify" && rng() < (config.verifyFailRate ?? 0)) runner.failChecks(start.runId, "Simulated failing check.");
      if (start.task === "review" && rng() < (config.reviewChangesRate ?? 0)) runner.requestChanges(start.runId, ["Simulated finding."]);
      const now = clock.now().getTime();
      const alive = now + startSec * 1000;
      inFlight++;
      // The Run workflow's first heartbeat, sent once it sees the Runner alive.
      schedule(alive, () => core.runHeartbeat({ runId: start.runId }));
      schedule(alive + sample(durations[start.task], rng) * 1000, () => finish(start.runId, 0));
    }
  };

  // The Run workflow's RunFinished step: retried on a deferred write as deployed (20 s, x1.5, at most 60 s, full
  // jitter, up to 100 tries), the core heartbeating the Run first.
  const finish = async (runId: string, attempt: number): Promise<void> => {
    try {
      await coreFor("runFinished").runFinished({ runId });
      inFlight--;
    } catch (err) {
      if (!isWriteDeferred(err) || attempt >= 99) throw err;
      await core.runHeartbeat({ runId });
      stats.retries++;
      const delayMs = Math.min(60_000, 20_000 * 1.5 ** attempt) * rng();
      schedule(clock.now().getTime() + delayMs, () => finish(runId, attempt + 1));
    }
  };

  // --- the deployed schedule: poll every minute ---
  const lastArrival = T0 + (config.tickets - 1) * spacingMs;
  const deadline = T0 + (config.maxHours ?? 48) * 3_600_000;
  const poll = async () => {
    await core.poll();
    const idle = inFlight === 0 && (await ledger.listQueued()).length === 0;
    if (clock.now().getTime() < deadline && (clock.now().getTime() <= lastArrival + 120_000 || !idle)) schedule(clock.now().getTime() + 60_000, poll);
  };
  schedule(T0 + 30_000, poll);

  // Each event is one core invocation, or a sleeping one resuming. It runs until it finishes or sleeps on the
  // simulated clock; the fakes do no real I/O, so one turn of the event loop gets it there.
  let failure: { err: unknown } | undefined;
  while (queue.length > 0) {
    const e = queue.shift()!;
    clock.advance(e.at - clock.now().getTime());
    lookedUp.clear(); // each event is one core invocation, with a fresh adapter
    e.run().catch((err: unknown) => {
      failure ??= { err };
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (failure) throw failure.err;
    watchStarts();
  }

  // --- what the factory recorded, in the live report's shape ---
  const runIds = [...new Set(ledger.outcomes.map((o) => o.runId))];
  const outcomes: RunOutcomeLogEntry[] = [];
  const laneRunIds = new Set<string>();
  for (const runId of runIds) {
    const r = await ledger.getLedgerRecord(runId);
    if (!r?.outcome || !r.finishedAt) continue;
    if (r.triggers.some((t) => t.mergeLane)) laneRunIds.add(runId);
    outcomes.push({
      event: "run-outcome",
      runId,
      repo: r.repo,
      ticket: r.ticket,
      task: r.task,
      outcome: r.outcome,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt.toISOString(),
      durationMs: r.finishedAt.getTime() - r.startedAt.getTime(),
      ...(r.slotAcquiredAt ? { slotAcquiredAt: r.slotAcquiredAt.toISOString(), queueWaitMs: r.slotAcquiredAt.getTime() - r.startedAt.getTime() } : {}),
      ...(r.runnerStartedAt && r.slotAcquiredAt ? { runnerStartedAt: r.runnerStartedAt.toISOString(), runnerStartMs: r.runnerStartedAt.getTime() - r.slotAcquiredAt.getTime() } : {}),
    });
  }
  // Merged by review's fast path or by the merge lane's Verify.
  const mergedAt = new Map(outcomes.filter((o) => o.outcome === "merged").map((o) => [o.ticket, new Date(o.finishedAt)]));
  const facts: TicketFacts[] = tickets.map((t) => ({ repo: t.repo, number: t.number, createdAt: t.createdAt, ...(mergedAt.has(t.number) ? { mergedAt: mergedAt.get(t.number)! } : {}) }));
  const final = new Set(["merged", "ready-for-review", "escalated"]);
  const lastByTicket = new Map(outcomes.map((o) => [o.ticket, o.outcome]));

  return {
    report: { runId: "sim", repos, cap: config.cap, window: { from: new Date(T0 - 60_000), to: clock.now() }, tickets: facts, outcomes, calls },
    unfinished: facts.filter((t) => !final.has(lastByTicket.get(t.number) ?? "")).length,
    simulatedMs: clock.now().getTime() - T0,
    laneRunIds,
    ...(budget === undefined ? {} : { pacer: stats }),
  };
}

/**
 * Wraps the fake GitHub port so every call is recorded as the requests the real adapter would make for it. As live,
 * each step first mints its own installation token for each repo it touches (`mintToken`, a POST that is not a
 * write), and the first step for a repo in a core invocation first looks up the repo's installation
 * (`findInstallation`): the deployed core builds its adapter, and so its installation cache, per invocation.
 * `lookedUp` is that cache; the caller clears it at each invocation.
 */
function countingGitHub(fake: FakeGitHub, clock: FakeClock, calls: CallEntry[], repos: readonly string[], lookedUp: Set<string>): GitHubPort {
  return new Proxy(fake as unknown as GitHubPort, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || !(prop in STEP_PERMISSIONS)) return value;
      const step = prop as keyof GitHubPort;
      const writes = Object.values(STEP_PERMISSIONS[step]).includes("write" as never);
      const requests = REQUESTS[step] ?? [{ method: writes ? "POST" : "GET", write: writes }];
      return (...args: unknown[]) => {
        const arg = args[0];
        const touched = step === "listActivity" ? repos : [typeof arg === "string" ? arg : (arg as { repo: string }).repo];
        const record = (repo: string, s: string, method: string, write: boolean, forStep?: string) =>
          calls.push({ event: "github-call", at: clock.now(), step: s, repo, ...(forStep ? { forStep } : {}), method, path: "/sim", status: method.startsWith("git") ? 0 : 200, write, durationMs: 0 });
        for (const repo of touched) {
          if (!lookedUp.has(repo)) {
            lookedUp.add(repo);
            record(repo, "findInstallation", "GET", false, step);
          }
          record(repo, "mintToken", "POST", false, step);
          for (const r of requests) record(repo, step, r.method, r.write);
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** A log-normal sample with the given median and 90th percentile. */
function sample(d: Duration, rng: () => number): number {
  const sigma = Math.log(d.p90Sec / d.p50Sec) / 1.2816;
  const u1 = Math.max(rng(), 1e-12);
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return d.p50Sec * Math.exp(sigma * z);
}

/** A small seeded PRNG, so a simulation is repeatable. */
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
