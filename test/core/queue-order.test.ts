// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { createFactoryCore, orderQueue, queueAges, type QueueOrder, type RunRecord, type Task } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";

/** One slot and three Tickets labelled for implement, so Runs queue behind each other. */
async function factory(queueOrder?: QueueOrder) {
  const clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  const github = new FakeGitHub(clock);
  const runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  const ledger = new FakeLedger();
  const core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1, ...(queueOrder ? { queueOrder } : {}) });
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-0" });
  for (const n of [1, 2, 3]) {
    github.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR, at: clock.now(), labels: ["agent:implement"] });
  }
  await core.poll();
  return {
    core,
    clock,
    heartbeatLatest: () => core.runHeartbeat({ runId: runner.started.at(-1)!.runId }),
    started: () => runner.started.map((s) => `${s.task}#${s.ticket}`),
    finishLatest: () => core.runFinished({ runId: runner.started.at(-1)!.runId }),
  };
}

describe("the order freed slots go to queued Runs (ADR-0009)", () => {
  it("is by stage by default, so a started Ticket's Verify goes ahead of new implements", async () => {
    const f = await factory();
    await f.finishLatest(); // implement#1 hands off to Verify, which queues behind implement#2 and #3
    await f.finishLatest();

    expect(f.started()).toEqual(["implement#1", "implement#2", "verify#1"]);
  });

  it("can be oldest queued first, so every queued implement starts before an earlier Ticket's Verify", async () => {
    const f = await factory("fifo");
    await f.finishLatest();
    await f.finishLatest();

    expect(f.started()).toEqual(["implement#1", "implement#2", "implement#3"]);
  });
});

describe("orderQueue", () => {
  let n = 0;
  const run = (task: Task, ticket: number, mergeLane = false): RunRecord => ({
    runId: `run-${++n}`,
    repo: REPO,
    ticket,
    task,
    triggers: [{ id: `t-${n}`, repo: REPO, ticket, task, ...(mergeLane ? { mergeLane: true as const } : {}) }],
    startedAt: new Date(0),
    runNumber: 1,
  });
  const queued = [run("implement", 5), run("rework", 4), run("verify", 3), run("review", 6), run("verify", 2, true), run("implement", 1)];
  const keys = (order: QueueOrder) => orderQueue(queued, order).map((r) => `${r.task}${r.triggers[0]!.mergeLane ? "(lane)" : ""}#${r.ticket}`);

  it("keeps fifo as given", () => {
    expect(keys("fifo")).toEqual(["implement#5", "rework#4", "verify#3", "review#6", "verify(lane)#2", "implement#1"]);
  });

  it("orders by stage, the lane's Verify first, oldest queued within a stage", () => {
    expect(keys("stage")).toEqual(["verify(lane)#2", "review#6", "verify#3", "rework#4", "implement#5", "implement#1"]);
  });

});

describe("queue ages, for the starved-queue alarm (ADR-0009)", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const queuedFor = (task: Task, minutes: number): RunRecord => ({
    runId: `${task}-${minutes}`,
    repo: REPO,
    ticket: minutes,
    task,
    triggers: [],
    startedAt: new Date(now.getTime() - minutes * 60_000),
    runNumber: 1,
  });

  it("are the oldest queued Run's wait per Task, leaving out Tasks with nothing queued", () => {
    expect(queueAges([queuedFor("implement", 5), queuedFor("verify", 2), queuedFor("implement", 40)], now)).toEqual([
      { task: "implement", queued: 2, oldestWaitMs: 40 * 60_000 },
      { task: "verify", queued: 1, oldestWaitMs: 2 * 60_000 },
    ]);
    expect(queueAges([], now)).toEqual([]);
  });

  it("are what a sweep reports, from the queue as the sweep leaves it", async () => {
    const f = await factory();
    f.clock.advance(30 * 60_000);
    await f.heartbeatLatest(); // implement#1 is alive, so the sweep leaves it its slot

    expect(await f.core.sweep()).toEqual({ queueAges: [{ task: "implement", queued: 2, oldestWaitMs: 30 * 60_000 }] });
  });
});
