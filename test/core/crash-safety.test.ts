// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A core Lambda can crash (a timeout, out of memory, a killed instance) between any two Ledger writes. Unlike a thrown
// error, nothing in that invocation runs afterwards: no catch, no runFailed of its own. Two such crashes used to strand
// a Ticket for good (ADR-0016):
// 1. between a Claim and its slot request or queueing: the Run held the Ticket, but nothing would ever start it;
// 2. in the sweep, between freeing a lost Run and claiming its retry: the Ticket had no Claim and no Trigger, and
//    nothing repeated the sweep's work.
// Here a Ledger crashes at its Nth call, for every N the step makes. The test then drops that core, builds a fresh one
// on the same Ledger and lets the factory's clock-driven entry points (poll, sweep) and the Run workflow carry on.
// Every Ticket must end merged or escalated. On a repo with a required independent check (ADR-0019), the PR that
// waits for its check holds the lane's turn with no Run, and only the sweep moves it on.
import { describe, expect, it } from "vitest";
import { MERGE_TURN_TIMEOUT_MS } from "../../src/core/factory-core.js";
import { createFactoryCore, DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES, defineTargetRepos, type FactoryCore, type FactoryOptions, type GitHubPort, type LedgerPort } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const T0 = new Date("2026-12-01T12:00:00Z");
const HEARTBEAT_TIMEOUT_MS = 5 * 60_000;

class Crash extends Error {
  override readonly name = "CoreCrashed";
}

/**
 * The Ledger as a core instance that dies at its `at`-th call sees it: that call never reaches the Ledger, and neither
 * does any later one from the same instance (the process is gone). `calls` counts every call made while armed.
 */
function crashingAt(fake: FakeLedger, at: number) {
  const state = { calls: 0, crashedAt: undefined as string | undefined };
  const port = new Proxy(fake as unknown as LedgerPort, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (state.crashedAt !== undefined) throw new Crash("the core already crashed");
        if (++state.calls === at) {
          state.crashedAt = String(prop);
          throw new Crash(`crashed at Ledger call ${at} (${String(prop)})`);
        }
        return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  });
  return { state, port };
}

function factory(options: FactoryOptions) {
  const clock = new FakeClock(T0);
  const github = new FakeGitHub(clock);
  const runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  const ledger = new FakeLedger();
  const coreOn = (port: LedgerPort): FactoryCore =>
    createFactoryCore(
      { github: github as GitHubPort, runner, ledger: port, clock },
      { targets: defineTargetRepos([{ repo: REPO, autonomous: true }]), maxConcurrentRuns: 2, heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, ...options },
    );
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-0" });
  const latest = (ticket: number, task: string) => runner.started.filter((s) => s.ticket === ticket && s.task === task).at(-1)!;
  return { clock, github, runner, ledger, coreOn, latest, core: coreOn(ledger) };
}
type Factory = ReturnType<typeof factory>;

const file = (f: Factory, ...tickets: number[]) => {
  for (const n of tickets) f.github.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR, at: f.clock.now(), labels: ["agent:implement"] });
};
const finish = (f: Factory, ticket: number, task: string) => f.core.runFinished({ runId: f.latest(ticket, task).runId });

/** Drives every Ticket on to its end, as the Run workflow, the Runner and the schedules would. */
async function drain(f: Factory, core: FactoryCore): Promise<void> {
  for (let round = 0; round < 60; round++) {
    const running = (await f.ledger.listRunning()).map((r) => r.run);
    // A Runner that started ends, and the workflow reports it. A slot whose Runner never started is the sweep's.
    const started = running.filter((r) => f.runner.started.some((s) => s.runId === r.runId));
    if (started.length > 0) {
      for (const run of started) await core.runFinished({ runId: run.runId });
      continue;
    }
    if (running.length === 0 && (await f.ledger.listQueued()).length === 0 && (await f.ledger.listMergeLanes()).length === 0) return;
    f.clock.advance(Math.max(HEARTBEAT_TIMEOUT_MS, MERGE_TURN_TIMEOUT_MS) + 60_000);
    await core.sweep();
  }
}

interface Scenario {
  readonly name: string;
  readonly tickets: readonly number[];
  readonly options?: FactoryOptions;
  readonly setUp: (f: Factory) => Promise<void>;
  /** The step that crashes. A runFinished's Run is reported to the workflow's runFailed when `workflow` is set. */
  readonly act: (f: Factory, core: FactoryCore) => Promise<unknown>;
  readonly runFinishedOf?: (f: Factory) => string;
  /** How each Ticket must end. */
  readonly ends?: "merged" | "escalated";
  /** What changes in the world between the crash and the recovery, such as CI reporting. */
  readonly beforeRecovery?: (f: Factory) => void;
}

/** A repo whose merges also need a GitHub Actions check (ADR-0019). */
const GATED = { targets: defineTargetRepos([{ repo: REPO, autonomous: true, requiredChecks: [{ name: "independent-check", app: "github-actions" }] }]) };
const CI_PASSES = () => [{ name: "independent-check", app: "github-actions", status: "completed" as const, conclusion: "success" }];
const CI_RUNNING = () => [{ name: "independent-check", app: "github-actions", status: "pending" as const }];

/** Every Ticket through review, with its PR waiting on its independent check, which then passes. */
async function waitingOnChecks(f: Factory, tickets: readonly number[]): Promise<void> {
  f.github.setCi(CI_RUNNING);
  file(f, ...tickets);
  await f.core.poll();
  for (const task of ["implement", "verify", "review"]) for (const t of tickets) await finish(f, t, task);
  expect(await f.ledger.mergeTurn(REPO)).toBeDefined();
}

/** Implement and Verify done for every Ticket, and main moved, so each review that passes goes to the merge lane. */
async function upToReview(f: Factory, tickets: readonly number[]): Promise<void> {
  file(f, ...tickets);
  await f.core.poll();
  for (const task of ["implement", "verify"]) for (const t of tickets) await finish(f, t, task);
  f.github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-1" });
}

const SCENARIOS: readonly Scenario[] = [
  {
    // Window 1: each Claim, then its slot (or queueing behind the cap of 2).
    name: "a poll claiming new Tickets",
    tickets: [1, 2, 3],
    setUp: async (f) => file(f, 1, 2, 3),
    act: (_f, core) => core.poll(),
  },
  {
    // Window 1 with admission: new work is queued, then admitted in one pass at the poll's end.
    name: "a poll claiming new Tickets, with a write budget",
    tickets: [1, 2, 3],
    options: { hourlyWriteBudget: 450 },
    setUp: async (f) => file(f, 1, 2, 3),
    act: (_f, core) => core.poll(),
  },
  {
    // Window 2: the sweep frees the lost Runs and claims their retries; Ticket 3 waits in the queue meanwhile.
    name: "a sweep retrying lost Runs",
    tickets: [1, 2, 3],
    setUp: async (f) => {
      file(f, 1, 2, 3);
      await f.core.poll();
      f.clock.advance(HEARTBEAT_TIMEOUT_MS + 60_000);
    },
    act: (_f, core) => core.sweep(),
  },
  {
    // Window 2, where the retry is over the limit and escalates instead.
    name: "a sweep escalating a lost Run whose retries are spent",
    tickets: [1],
    options: { maxRunRetries: 0 },
    ends: "escalated",
    setUp: async (f) => {
      file(f, 1);
      await f.core.poll();
      f.clock.advance(HEARTBEAT_TIMEOUT_MS + 60_000);
    },
    act: (_f, core) => core.sweep(),
  },
  {
    name: "runFailed retrying a failed Run",
    tickets: [1, 2, 3],
    setUp: async (f) => {
      file(f, 1, 2, 3);
      await f.core.poll();
    },
    act: (f, core) => core.runFailed({ runId: f.latest(1, "implement").runId }),
  },
  {
    // The Verify Handoff is claimed while the implement Run still holds its slot; Ticket 3 waits for that slot.
    name: "an implement Run handing off to Verify",
    tickets: [1, 2, 3],
    setUp: async (f) => {
      file(f, 1, 2, 3);
      await f.core.poll();
    },
    act: (f, core) => core.runFinished({ runId: f.latest(1, "implement").runId }),
    runFinishedOf: (f) => f.latest(1, "implement").runId,
  },
  {
    // The review finds main moved, so the lane merges main into the PR and claims its lane Verify.
    name: "a review sending its PR to the merge lane, which claims a lane Verify",
    tickets: [1, 2],
    setUp: (f) => upToReview(f, [1, 2]),
    act: (f, core) => core.runFinished({ runId: f.latest(1, "review").runId }),
    runFinishedOf: (f) => f.latest(1, "review").runId,
  },
  {
    // The lane's Verify merges Ticket 1, and the lane moves on to Ticket 2, waiting behind it.
    name: "a merge lane's Verify merging and moving the lane on",
    tickets: [1, 2],
    setUp: async (f) => {
      await upToReview(f, [1, 2]);
      for (const t of [1, 2]) await finish(f, t, "review");
      expect(f.latest(1, "verify").triggers.some((t) => t.mergeLane)).toBe(true);
    },
    act: (f, core) => core.runFinished({ runId: f.latest(1, "verify").runId }),
    runFinishedOf: (f) => f.latest(1, "verify").runId,
  },
  {
    // The sweep finds the waiting PR's check passed, merges it, forgets its idle record and ends its turn (ADR-0019).
    name: "a sweep merging a PR whose independent check passed while it waited",
    tickets: [1, 2],
    options: GATED,
    setUp: async (f) => {
      await waitingOnChecks(f, [1, 2]);
      f.github.setCi(CI_PASSES);
    },
    act: (_f, core) => core.sweep(),
  },
  {
    // The review holds the turn for its PR, whose check is still running, and frees its slot without a Run.
    name: "a review whose PR waits for its independent check",
    tickets: [1],
    options: GATED,
    setUp: async (f) => {
      f.github.setCi(CI_RUNNING);
      file(f, 1);
      await f.core.poll();
      for (const task of ["implement", "verify"]) await finish(f, 1, task);
    },
    act: (f, core) => core.runFinished({ runId: f.latest(1, "review").runId }),
    runFinishedOf: (f) => f.latest(1, "review").runId,
    beforeRecovery: (f) => f.github.setCi(CI_PASSES),
  },
  {
    // The lane Verify passes on the merge commit, whose check is still running: the turn stays with it.
    name: "a lane Verify whose merge commit waits for its independent check",
    tickets: [1, 2],
    options: GATED,
    setUp: async (f) => {
      f.github.setCi(CI_RUNNING);
      await upToReview(f, [1, 2]);
      for (const t of [1, 2]) await finish(f, t, "review");
    },
    act: (f, core) => core.runFinished({ runId: f.latest(1, "verify").runId }),
    runFinishedOf: (f) => f.latest(1, "verify").runId,
    beforeRecovery: (f) => f.github.setCi(CI_PASSES),
  },
  {
    // The check never reports: the sweep hands the PR to a human and the lane moves on.
    name: "a sweep escalating a PR whose independent check never came",
    tickets: [1],
    options: GATED,
    ends: "escalated",
    setUp: async (f) => {
      await waitingOnChecks(f, [1]);
      f.clock.advance(DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES * 60_000 + 60_000);
    },
    act: (_f, core) => core.sweep(),
  },
];

/** Ledger calls the scenario's step makes when nothing crashes. */
async function callsMade(scenario: Scenario): Promise<number> {
  const f = factory(scenario.options ?? {});
  await scenario.setUp(f);
  const crashing = crashingAt(f.ledger, Number.MAX_SAFE_INTEGER);
  await scenario.act(f, f.coreOn(crashing.port));
  return crashing.state.calls;
}

function endOf(f: Factory, ticket: number): string {
  if (f.github.ticketLabels(REPO, ticket).includes("ready-for-human")) return "escalated";
  const head = f.github.branchHead(REPO, `agent/${ticket}`);
  if (head !== undefined && f.github.branchHistory(REPO, "main").includes(head)) return "merged";
  return "stranded";
}

describe("a core that crashes between Ledger writes (ADR-0016)", () => {
  for (const scenario of SCENARIOS) {
    const workflows = scenario.runFinishedOf ? (["sweep only", "runFailed, then sweep"] as const) : (["sweep only"] as const);
    for (const recovery of workflows) {
      it(`never strands a Ticket after ${scenario.name}, wherever the core crashes (${recovery})`, async () => {
        const total = await callsMade(scenario);
        expect(total).toBeGreaterThan(1);
        for (let at = 1; at <= total; at++) {
          const f = factory(scenario.options ?? {});
          await scenario.setUp(f);
          const runId = scenario.runFinishedOf?.(f);
          const crashing = crashingAt(f.ledger, at);
          await expect(scenario.act(f, f.coreOn(crashing.port))).rejects.toThrow(Crash);
          const where = `${scenario.name}, crashing at Ledger call ${at} of ${total} (${crashing.state.crashedAt}), ${recovery}`;

          // A fresh core on the same Ledger. The Run workflow reports a crashed runFinished to runFailed; the poll and
          // sweep schedules carry on as ever.
          scenario.beforeRecovery?.(f);
          const core = f.coreOn(f.ledger);
          if (recovery === "runFailed, then sweep" && runId !== undefined) await core.runFailed({ runId });
          await core.poll();
          await core.sweep();
          await drain(f, core);

          for (const ticket of scenario.tickets) expect(endOf(f, ticket), `${where}: #${ticket}`).toBe(scenario.ends ?? "merged");
          expect(await f.ledger.listRunning(), where).toEqual([]);
          expect(await f.ledger.listQueued(), where).toEqual([]);
          expect(await f.ledger.listMergeLanes(), where).toEqual([]);
        }
      });
    }
  }
});
