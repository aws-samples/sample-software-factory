// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// #34: in load test a4, an implement Run recorded `pr-opened`, and then a Ledger write failed (a DynamoDB transaction
// conflict) while runFinished freed its slot and started the Verify Handoff. The Run workflow went to runFailed, which
// saw an outcome that wasn't a failure, released the Claim and stopped: no Verify, no retry, no Escalation, and the
// Ticket sat with a draft PR. Now runFailed finishes what the recorded outcome implies by running the finished-Run
// logic again (ADR-0014 makes every step of it safe to repeat), so wherever after the outcome a Ledger call fails, the
// Ticket ends as if nothing had failed.
import { describe, expect, it } from "vitest";
import { MERGE_TURN_TIMEOUT_MS, RUN_FAILED_AFTER_OUTCOME_EVENT } from "../../src/core/factory-core.js";
import { createFactoryCore, defineTargetRepos, type GitHubPort, type LedgerPort } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const T0 = new Date("2026-12-01T12:00:00Z");
const TICKETS = [1, 2];

/** The error a4's RunFinished threw: what a Ledger write that keeps meeting another transaction ends with. */
function transactionConflict(): Error {
  return Object.assign(new Error("Transaction is ongoing for the item"), { name: "TransactionConflictException" });
}

/**
 * Once armed for a Run, counts the Ledger calls after that Run's outcome is recorded, and fails the `at`-th of them,
 * before it reaches the Ledger.
 */
function failingAfterOutcome(fake: FakeLedger) {
  const state = { runId: undefined as string | undefined, at: 0, calls: 0, recorded: false, failed: undefined as string | undefined };
  const port = new Proxy(fake as unknown as LedgerPort, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const call = () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (state.runId === undefined) return call();
        if (!state.recorded) {
          const result = await call();
          if (prop === "recordOutcome" && (args[0] as { runId: string }).runId === state.runId) state.recorded = true;
          return result;
        }
        if (++state.calls !== state.at) return call();
        state.runId = undefined; // once
        state.failed = String(prop);
        throw transactionConflict();
      };
    },
  });
  return { state, port };
}

function factory(ledgerPort?: (fake: FakeLedger) => LedgerPort) {
  const clock = new FakeClock(T0);
  const github = new FakeGitHub(clock);
  const runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  const ledger = new FakeLedger();
  const core = createFactoryCore(
    { github: github as GitHubPort, runner, ledger: ledgerPort?.(ledger) ?? ledger, clock },
    { targets: defineTargetRepos([{ repo: REPO, autonomous: true }]), maxConcurrentRuns: 3 },
  );
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-0" });
  const latest = (ticket: number, task: string) => runner.started.filter((s) => s.ticket === ticket && s.task === task).at(-1)!;
  const finish = (ticket: number, task: string) => core.runFinished({ runId: latest(ticket, task).runId });
  return { clock, github, runner, ledger, core, latest, finish };
}
type Factory = ReturnType<typeof factory>;

const file = (f: Factory, ...tickets: number[]) => {
  for (const n of tickets) f.github.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR, at: f.clock.now(), labels: ["agent:implement"] });
};

interface Scenario {
  readonly name: string;
  readonly setUp: (f: Factory) => Promise<void>;
  readonly ticket: number;
  readonly task: string;
}

const SCENARIOS: readonly Scenario[] = [
  // a4's case: the implement Run opened the PR; its Verify Handoff is what was lost.
  { name: "an implement Run (then Verify)", ticket: 1, task: "implement", setUp: async (f) => (file(f, 1, 2), void (await f.core.poll())) },
  {
    name: "a Verify Run (then review)",
    ticket: 1,
    task: "verify",
    setUp: async (f) => {
      file(f, 1, 2);
      await f.core.poll();
      await f.finish(1, "implement");
    },
  },
  {
    // Ticket 1's review takes the merge turn and merges; the lane then moves on to Ticket 2.
    name: "a review Run that takes the merge turn",
    ticket: 1,
    task: "review",
    setUp: async (f) => {
      file(f, 1, 2);
      await f.core.poll();
      for (const task of ["implement", "verify"]) for (const t of TICKETS) await f.finish(t, task);
    },
  },
  {
    // Ticket 1's lane Verify merges it, and the lane moves on to Ticket 2, waiting behind it.
    name: "a merge lane's Verify Run",
    ticket: 1,
    task: "verify",
    setUp: async (f) => {
      file(f, 1, 2);
      await f.core.poll();
      for (const task of ["implement", "verify"]) for (const t of TICKETS) await f.finish(t, task);
      f.github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-1" }); // main moves after Verify
      for (const t of TICKETS) await f.finish(t, "review");
      expect(f.latest(1, "verify").triggers.some((t) => t.mergeLane)).toBe(true);
    },
  },
];

/** Ledger calls the scenario's runFinished makes after its outcome is recorded, when nothing fails. */
async function callsAfterOutcome(scenario: Scenario): Promise<number> {
  let failing!: ReturnType<typeof failingAfterOutcome>;
  const f = factory((fake) => (failing = failingAfterOutcome(fake)).port);
  await scenario.setUp(f);
  Object.assign(failing.state, { runId: f.latest(scenario.ticket, scenario.task).runId, at: Number.MAX_SAFE_INTEGER });
  await f.finish(scenario.ticket, scenario.task);
  return failing.state.calls;
}

/** Drives both Tickets on to the end, finishing whatever Run each has going, as a load test would. */
async function drain(f: Factory): Promise<void> {
  for (let round = 0; round < 20; round++) {
    const running = (await f.ledger.listRunning()).map((r) => r.run);
    if (running.length === 0) return;
    for (const run of running) await f.core.runFinished({ runId: run.runId });
  }
}

describe("a Run whose workflow fails after its outcome is recorded (#34)", () => {
  for (const scenario of SCENARIOS) {
    it(`ends ${scenario.name} as if nothing failed, whichever Ledger call after the outcome fails`, async () => {
      const total = await callsAfterOutcome(scenario);
      expect(total).toBeGreaterThan(0);
      const plain = factory();
      await scenario.setUp(plain);
      await plain.finish(scenario.ticket, scenario.task);
      await drain(plain);
      expect(plain.github.branchHead(REPO, "main")).not.toBe("main-0");

      for (let at = 1; at <= total; at++) {
        let failing!: ReturnType<typeof failingAfterOutcome>;
        const f = factory((fake) => (failing = failingAfterOutcome(fake)).port);
        await scenario.setUp(f);
        const runId = f.latest(scenario.ticket, scenario.task).runId;
        Object.assign(failing.state, { runId, at });
        await expect(f.finish(scenario.ticket, scenario.task)).rejects.toThrow(/Transaction is ongoing/);
        const where = `${scenario.name}, Ledger call ${at} after the outcome (${failing.state.failed}) failing`;

        // The Run workflow catches the failure and calls runFailed.
        const summary = await f.core.runFailed({ runId });
        expect(summary.afterOutcome, where).toMatchObject({ event: RUN_FAILED_AFTER_OUTCOME_EVENT, runId, ticket: scenario.ticket, task: scenario.task, finished: true });
        // A Run given a slot but never its Runner, or a merge turn taken with no Run, is the sweep's (ADR-0014). Runs
        // whose Runner did start keep heartbeating meanwhile.
        f.clock.advance(MERGE_TURN_TIMEOUT_MS + 60_000);
        for (const { run } of await f.ledger.listRunning()) if (f.runner.started.some((s) => s.runId === run.runId)) await f.core.runHeartbeat({ runId: run.runId });
        await f.core.sweep();
        await drain(f);

        // Never stranded: both Tickets merge, through the same Runs, to the same main.
        for (const ticket of TICKETS) expect(f.github.pullRequests.find((pr) => pr.head === `agent/${ticket}`), `${where}: #${ticket}`).toBeDefined();
        expect(f.github.branchHead(REPO, "main"), where).toBe(plain.github.branchHead(REPO, "main"));
        const started = (g: Factory) => g.runner.started.map((s) => `${s.task}#${s.ticket}`).sort();
        if (failing.state.failed === "enqueueMerge") {
          // The lane had merged main into the next PR's branch, but not noted the new head: next time it finds a commit
          // on the branch review never saw, so the PR gets an ordinary Verify and a second review (ADR-0014). Slower, never wrong.
          expect(started(f), where).toEqual([...started(plain), "review#2"].sort()); // its Verify is that ordinary one, not the lane's
        } else if (failing.state.failed === "setMergeTurnRun") {
          // The lane claimed the next PR's Verify but couldn't mark its turn with it. The Run is queued and runs as an
          // ordinary Verify, and the turn, held with no Run, is freed by the sweep: the PR merges after an extra Verify
          // and review or two. Slower, never wrong.
          const extra = [...started(f)];
          for (const s of started(plain)) {
            expect(extra, where).toContain(s);
            extra.splice(extra.indexOf(s), 1);
          }
          expect(extra.length, where).toBeGreaterThan(0);
          expect(extra.every((s) => s === "verify#2" || s === "review#2"), `${where}: ${extra.join(", ")}`).toBe(true);
        } else expect(started(f), where).toEqual(started(plain));
        expect(await f.ledger.listRunning(), where).toEqual([]);
        expect(await f.ledger.listQueued(), where).toEqual([]);
        expect(await f.ledger.listMergeLane(REPO), where).toEqual([]);
      }
    });
  }

  it("raises the Verify Handoff a4's implement Run lost, and says so for the log", async () => {
    let failing!: ReturnType<typeof failingAfterOutcome>;
    const f = factory((fake) => (failing = failingAfterOutcome(fake)).port);
    file(f, 1);
    await f.core.poll();
    const run = f.latest(1, "implement");
    Object.assign(failing.state, { runId: run.runId, at: 1 });
    await expect(f.core.runFinished({ runId: run.runId })).rejects.toThrow();

    const summary = await f.core.runFailed({ runId: run.runId });

    expect(f.latest(1, "verify")).toMatchObject({ ticket: 1, task: "verify" });
    expect(f.latest(1, "verify").triggers).toEqual([expect.objectContaining({ id: `${run.runId}:verify` })]);
    expect(summary.afterOutcome).toEqual({
      event: RUN_FAILED_AFTER_OUTCOME_EVENT,
      runId: run.runId,
      repo: REPO,
      ticket: 1,
      task: "implement",
      outcome: "pr-opened",
      by: "runFailed",
      finished: true,
    });
    expect(f.github.pullRequests).toHaveLength(1); // found, not opened again
  });

  it("retries the Run instead, if finishing it fails again, so the Ticket still gets a Run", async () => {
    const f = factory();
    file(f, 1);
    await f.core.poll();
    const run = (await f.ledger.getRun(f.latest(1, "implement").runId))!;
    await f.ledger.recordOutcome({ runId: run.runId, repo: REPO, ticket: 1, task: "implement", outcome: "pr-opened", startedAt: run.startedAt, finishedAt: f.clock.now() });
    f.runner.fetchCommits = async () => {
      throw new Error("Run left no commits");
    };

    const summary = await f.core.runFailed({ runId: run.runId });

    expect(summary.afterOutcome).toMatchObject({ outcome: "pr-opened", finished: false, error: "Run left no commits" });
    expect(f.latest(1, "implement").triggers).toEqual([expect.objectContaining({ id: `retry:${run.runId}`, retry: 1 })]);
  });

  it("logs nothing extra for a Run that failed before any outcome", async () => {
    const f = factory();
    file(f, 1);
    await f.core.poll();

    const summary = await f.core.runFailed({ runId: f.latest(1, "implement").runId });

    expect(summary.afterOutcome).toBeUndefined();
  });

  it("finishes what the outcome implies for a Run the sweep reclaims with its outcome recorded", async () => {
    let failing!: ReturnType<typeof failingAfterOutcome>;
    const f = factory((fake) => (failing = failingAfterOutcome(fake)).port);
    file(f, 1);
    await f.core.poll();
    const run = f.latest(1, "implement");
    Object.assign(failing.state, { runId: run.runId, at: 1 }); // the Claim's release: the slot stays held
    await expect(f.core.runFinished({ runId: run.runId })).rejects.toThrow();
    f.clock.advance(10 * 60_000); // and the workflow's runFailed never came

    const summary = await f.core.sweep();

    expect(summary.afterOutcome).toEqual([expect.objectContaining({ runId: run.runId, outcome: "pr-opened", by: "sweep", finished: true })]);
    expect(f.latest(1, "verify").triggers).toEqual([expect.objectContaining({ id: `${run.runId}:verify` })]);
  });
});
