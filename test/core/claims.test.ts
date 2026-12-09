// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { beforeEach, describe, expect, it } from "vitest";
import { createFactoryCore, type FactoryCore } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";

let clock: FakeClock;
let github: FakeGitHub;
let runner: FakeRunner;
let ledger: FakeLedger;
let core: FactoryCore;

beforeEach(() => {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  github = new FakeGitHub();
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  core = createFactoryCore({ github, runner, ledger, clock });
  github.addCollaborator(REPO, COLLABORATOR);
});

function labelForImplement(ticket: number): void {
  github.label({ repo: REPO, ticket, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
}

describe("Triggers that arrive during an active Run", () => {
  beforeEach(() => {
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    labelForImplement(42);
  });

  it("are coalesced into exactly one follow-up Run carrying all three", async () => {
    await core.poll();
    const first = runner.started[0]!;

    for (let i = 0; i < 3; i++) {
      clock.advance(10_000);
      labelForImplement(42);
      await core.poll();
    }
    expect(runner.started).toHaveLength(1); // nothing starts while the Ticket is Claimed

    await core.runFinished({ runId: first.runId });

    expect(runner.started).toHaveLength(2);
    const followUp = runner.started[1]!;
    expect(followUp).toMatchObject({ repo: REPO, ticket: 42, task: "implement", branch: "agent/42" });
    expect(followUp.triggers).toHaveLength(3);
    expect(new Set(followUp.triggers.map((t) => t.id)).size).toBe(3);
    expect(followUp.triggers.map((t) => t.id)).not.toContain(first.triggers[0]!.id);

    // The follow-up's Triggers are consumed: finishing it starts nothing further.
    clock.advance(10_000);
    await core.poll();
    await core.runFinished({ runId: followUp.runId });
    expect(runner.started).toHaveLength(2);
  });
});

describe("the global concurrency cap", () => {
  beforeEach(() => {
    for (let n = 1; n <= 11; n++) {
      github.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR });
      labelForImplement(n);
      clock.advance(1_000);
    }
  });

  it("queues the eleventh Run instead of rejecting it, and starts it when a slot is released", async () => {
    await core.poll();

    expect(runner.started).toHaveLength(10);
    expect(runner.started.map((s) => s.ticket)).not.toContain(11);
    expect(ledger.claims).toContainEqual({ repo: REPO, ticket: 11 }); // queued: Claimed, waiting for a slot

    clock.advance(30_000);
    await core.poll(); // re-observing the same Triggers neither starts nor drops the queued Run
    expect(runner.started).toHaveLength(10);

    await core.runFinished({ runId: runner.started[0]!.runId });

    expect(runner.started).toHaveLength(11);
    expect(runner.started[10]).toMatchObject({ repo: REPO, ticket: 11, task: "implement", branch: "agent/11" });
  });

  it("records how long the queued Run waited for its slot, and when its Runner was first seen alive (#19)", async () => {
    const claimedAt = clock.now();
    await core.poll();
    const first = runner.started[0]!;
    await core.runHeartbeat({ runId: first.runId });

    clock.advance(90_000);
    await core.runFinished({ runId: first.runId });
    const queued = runner.started[10]!;
    clock.advance(4_000);
    await core.runHeartbeat({ runId: queued.runId });

    expect(await ledger.getLedgerRecord(first.runId)).toMatchObject({ slotAcquiredAt: claimedAt, runnerStartedAt: claimedAt });
    const record = await ledger.getLedgerRecord(queued.runId);
    expect(record!.slotAcquiredAt!.getTime() - record!.startedAt.getTime()).toBe(90_000);
    expect(record!.runnerStartedAt!.getTime() - record!.slotAcquiredAt!.getTime()).toBe(4_000);
  });

  it("starts queued Runs oldest first, one per released slot", async () => {
    github.fileTicket({ repo: REPO, number: 12, title: "Ticket 12", author: COLLABORATOR });
    labelForImplement(12);
    await core.poll();
    expect(runner.started).toHaveLength(10);

    await core.runFinished({ runId: runner.started[0]!.runId });
    expect(runner.started.map((s) => s.ticket).slice(10)).toEqual([11]);

    await core.runFinished({ runId: runner.started[1]!.runId });
    expect(runner.started.map((s) => s.ticket).slice(10)).toEqual([11, 12]);
  });

  it("is configurable", async () => {
    core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 3 });
    await core.poll();
    expect(runner.started).toHaveLength(3);
  });
});

describe("the sweep", () => {
  const HEARTBEAT_TIMEOUT_MS = 5 * 60_000;

  beforeEach(() => {
    core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns: 1, heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS });
    for (const n of [1, 2]) {
      github.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR });
      labelForImplement(n);
    }
  });

  it("reclaims the Claim and slot of a Run that stops heartbeating, and the queued Run starts", async () => {
    await core.poll();
    const crashed = runner.started[0]!;
    expect(runner.started).toHaveLength(1); // Ticket 2 is queued behind the cap of 1

    clock.advance(60_000);
    await core.runHeartbeat({ runId: crashed.runId });
    clock.advance(HEARTBEAT_TIMEOUT_MS + 1); // then silence
    await core.sweep();

    expect(runner.terminated).toEqual([crashed.runId]);
    expect(ledger.releasedClaims).toEqual([{ repo: REPO, ticket: crashed.ticket }]);
    expect(ledger.releasedSlots).toEqual([crashed.runId]);
    expect(ledger.outcomes).toEqual([
      expect.objectContaining({ runId: crashed.runId, ticket: crashed.ticket, outcome: "heartbeat-lost" }),
    ]);
    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]).toMatchObject({ ticket: 2 });
  });

  it("leaves a Run that keeps heartbeating alone", async () => {
    await core.poll();
    const healthy = runner.started[0]!;

    for (let i = 0; i < 5; i++) {
      clock.advance(HEARTBEAT_TIMEOUT_MS - 1_000);
      await core.runHeartbeat({ runId: healthy.runId });
      await core.sweep();
    }

    expect(runner.terminated).toEqual([]);
    expect(ledger.releasedClaims).toEqual([]);
    expect(runner.started).toHaveLength(1);
  });

  it("counts a Run that never heartbeated from when it got its slot, not from when it was queued", async () => {
    await core.poll();
    const first = runner.started[0]!;
    clock.advance(HEARTBEAT_TIMEOUT_MS - 1_000);
    await core.runHeartbeat({ runId: first.runId });
    await core.runFinished({ runId: first.runId }); // Ticket 2 gets the slot now, after waiting in the queue
    const second = runner.started[1]!;

    clock.advance(HEARTBEAT_TIMEOUT_MS - 1_000);
    await core.sweep();
    expect(runner.terminated).not.toContain(second.runId);

    clock.advance(2_000);
    await core.sweep();
    expect(runner.terminated).toContain(second.runId);
  });

  it("starts the follow-up for Triggers coalesced against the swept Run's Ticket", async () => {
    await core.poll();
    const crashed = runner.started[0]!;
    clock.advance(10_000);
    labelForImplement(1);
    await core.poll();

    clock.advance(HEARTBEAT_TIMEOUT_MS + 1);
    await core.sweep();

    // The freed slot goes to the queued Run first; the follow-up waits behind it.
    expect(runner.started.map((s) => s.ticket)).toEqual([1, 2]);
    await core.runFinished({ runId: runner.started[1]!.runId });
    expect(runner.started.map((s) => s.ticket)).toEqual([1, 2, 1]);
    expect(runner.started[2]!.triggers).toHaveLength(1);
    expect(runner.started[2]!.runId).not.toBe(crashed.runId);
  });
});
