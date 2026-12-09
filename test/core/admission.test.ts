// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Admission against the hourly GitHub write budget (#27, ADR-0011): new Tickets wait while the budget is short, and
// the later stages of Tickets under way still start, since their writes are what land merges.
import { describe, expect, it } from "vitest";
import { GitHubWriteDeferred } from "../../src/adapters/github-app/paced-github.js";
import { createFactoryCore, defineTargetRepos, type GitHubPort } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const T0 = new Date("2026-12-01T12:00:00Z");

function factory(options: { hourlyWriteBudget?: number; cap?: number; github?: (fake: FakeGitHub) => GitHubPort } = {}) {
  const clock = new FakeClock(T0);
  const fake = new FakeGitHub(clock);
  const runner = new FakeRunner({ branchTip: (repo, branch) => fake.branchHead(repo, branch) });
  const ledger = new FakeLedger();
  const github = options.github?.(fake) ?? fake;
  const core = createFactoryCore(
    { github, runner, ledger, clock },
    {
      maxConcurrentRuns: options.cap ?? 10,
      targets: defineTargetRepos([{ repo: REPO, autonomous: true }]),
      ...(options.hourlyWriteBudget === undefined ? {} : { hourlyWriteBudget: options.hourlyWriteBudget }),
    },
  );
  fake.addCollaborator(REPO, COLLABORATOR);
  fake.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  fake.pushAsHuman({ repo: REPO, branch: "main", sha: "main-0" });
  const file = (...numbers: number[]) => {
    for (const n of numbers) fake.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR, at: clock.now(), labels: ["agent:implement"] });
  };
  /** Writes someone else made this hour, as the paced writer would have counted them. */
  const spend = async (writes: number) => {
    for (let i = 0; i < writes; i++) await ledger.reserveWrite(clock.now(), { spacingMs: 0, maxWaitMs: 0 });
  };
  const started = () => runner.started.map((s) => `${s.task}#${s.ticket}`);
  const finish = (task: string, ticket: number) => core.runFinished({ runId: runner.started.find((s) => s.task === task && s.ticket === ticket)!.runId });
  return { clock, fake, runner, ledger, core, file, spend, started, finish };
}

describe("admission against the hourly write budget (ADR-0011)", () => {
  it("starts new Tickets as before while the budget has room for them and the Tickets under way", async () => {
    const f = factory({ hourlyWriteBudget: 450, cap: 2 });
    f.file(1, 2, 3);
    const summary = await f.core.poll();

    expect(f.started()).toEqual(["implement#1", "implement#2"]);
    expect(summary.writeBudget).toMatchObject({ hourlyBudget: 450, usedLastHour: 0, remaining: 450, reserved: 20, admitting: true, newWorkQueued: 1 });
  });

  it("admits a new Ticket only if its 10 writes fit after the 10 each Ticket under way still needs", async () => {
    const f = factory({ hourlyWriteBudget: 40 });
    await f.spend(10);
    f.file(1, 2, 3);
    const summary = await f.core.poll();

    // 10 spent, then 10 for each of two Tickets admitted, leaves 10: room for a third only, exactly.
    expect(f.started()).toEqual(["implement#1", "implement#2", "implement#3"]);
    expect(summary.writeBudget).toMatchObject({ reserved: 30, admitting: false, newWorkQueued: 0 });
  });

  it("holds new Tickets in the queue while the budget is short, starting nothing", async () => {
    const f = factory({ hourlyWriteBudget: 40 });
    await f.spend(35);
    f.file(1, 2);
    const summary = await f.core.poll();

    expect(f.started()).toEqual([]);
    expect((await f.ledger.listQueued()).map((r) => `${r.task}#${r.ticket}`)).toEqual(["implement#1", "implement#2"]);
    expect(summary.writeBudget).toMatchObject({ remaining: 5, admitting: false, newWorkQueued: 2 });
  });

  it("still starts a Ticket's later stages while the budget is short: they turn spent writes into merges", async () => {
    const f = factory({ hourlyWriteBudget: 40 });
    f.file(1);
    await f.core.poll();
    await f.spend(30);
    f.file(2);
    await f.core.poll(); // #1's implement holds 10 of the remaining 10: #2 waits

    await f.finish("implement", 1);
    expect(f.started()).toEqual(["implement#1", "verify#1"]);
    await f.finish("verify", 1);
    expect(f.started()).toEqual(["implement#1", "verify#1", "review#1"]);
    expect((await f.ledger.listQueued()).map((r) => `${r.task}#${r.ticket}`)).toEqual(["implement#2"]);
  });

  it("starts the held-back Tickets at a poll or sweep once the hour's writes slide out", async () => {
    const f = factory({ hourlyWriteBudget: 40 });
    await f.spend(35);
    f.file(1, 2);
    await f.core.poll();
    expect(f.started()).toEqual([]);

    f.clock.advance(61 * 60_000); // 4 of the 5 minutes the 35 were made in are still inside the hour: 28 count
    const swept = await f.core.sweep();
    expect(f.started()).toEqual(["implement#1"]); // 28 + 10 fits in 40; 28 + 20 does not
    expect(swept.writeBudget).toMatchObject({ admitting: false, newWorkQueued: 1 });

    f.clock.advance(4 * 60_000);
    await f.core.poll();
    expect(f.started()).toEqual(["implement#1", "implement#2"]);
  });

  it("changes nothing without a budget: no admission, and no budget in the summaries", async () => {
    const f = factory({ cap: 2 });
    await f.spend(1_000);
    f.file(1, 2);
    const summary = await f.core.poll();

    expect(f.started()).toEqual(["implement#1", "implement#2"]);
    expect(summary.writeBudget).toBeUndefined();
    expect((await f.core.sweep()).writeBudget).toBeUndefined();
  });

  it("starts a failed Run's retry as the admitted Ticket it is, reserving its writes once, not as new work (#33)", async () => {
    const f = factory({ hourlyWriteBudget: 10 });
    f.file(1, 2);
    await f.core.poll();
    expect(f.started()).toEqual(["implement#1"]); // 2 waits: 1's 10 writes take the whole budget

    await f.core.runFailed({ runId: f.runner.started[0]!.runId });

    expect(f.started()).toEqual(["implement#1", "implement#1"]); // the retry, not Ticket 2
    const { writeBudget } = await f.core.sweep();
    expect(writeBudget).toMatchObject({ reserved: 10, admitting: false, newWorkQueued: 1 });
  });
});

describe("a runFinished whose first write is deferred (ADR-0011)", () => {
  const WRITES = new Set(["pushBundle", "openPullRequest", "commentOnTicket", "postCheckRun", "postPullRequestReview", "labelTicket", "labelPullRequest", "markPullRequestReady", "fastForwardBranch", "mergeBaseIntoBranch"]);

  /** Once armed, defers the next write, once, as the paced writer would when the backlog is long. */
  function deferringOnce(fake: FakeGitHub) {
    const state = { armed: false };
    const port = new Proxy(fake as unknown as GitHubPort, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (state.armed && WRITES.has(String(prop))) {
            state.armed = false;
            throw new GitHubWriteDeferred(String(prop), "backlog", new Date(T0.getTime() + 30_000));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { state, port };
  }

  it.each(["implement", "verify", "review"] as const)("changes nothing before it throws, so the workflow's retry of a %s Run's end does it all once", async (task) => {
    const plain = factory();
    let deferring!: ReturnType<typeof deferringOnce>;
    const f = factory({ github: (fake) => (deferring = deferringOnce(fake)).port });
    for (const g of [plain, f]) {
      g.file(1);
      await g.core.poll();
      for (const step of ["implement", "verify", "review"] as const) {
        if (step === task) break;
        await g.finish(step, 1);
      }
    }

    deferring.state.armed = true;
    await expect(f.finish(task, 1)).rejects.toBeInstanceOf(GitHubWriteDeferred);
    const run = f.runner.started.find((s) => s.task === task)!;
    expect((await f.ledger.getLedgerRecord(run.runId))!.outcome).toBeUndefined();
    expect((await f.ledger.listRunning()).map((r) => r.run.runId)).toEqual([run.runId]);

    await f.finish(task, 1); // the workflow's retry
    await plain.finish(task, 1);
    expect(f.started()).toEqual(plain.started());
    expect(f.ledger.outcomes.map((o) => o.outcome)).toEqual(plain.ledger.outcomes.map((o) => o.outcome));
    expect(f.fake.ticketComments(REPO, 1)).toEqual(plain.fake.ticketComments(REPO, 1));
    expect(f.fake.reviews).toEqual(plain.fake.reviews);
    expect(f.fake.pushes.length).toBe(plain.fake.pushes.length);
  });
});
