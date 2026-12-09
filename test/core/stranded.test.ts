// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// #38: the sweep reports a Ticket left with no Run after an outcome that called for one, for the stranded-Ticket
// alarm. Nothing in the core should strand a Ticket (ADR-0016), so these strand one through the Ledger directly, as a
// bug would, and check that the factory's own normal paths leave nothing to report.
import { beforeEach, describe, expect, it } from "vitest";
import { createFactoryCore, defineTargetRepos, STRANDED_AFTER_MS, type FactoryCore } from "../../src/core/index.js";
import type { RunOutcome, Trigger } from "../../src/core/ports.js";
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
  github = new FakeGitHub(clock);
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-1" });
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  core = createFactoryCore({ github, runner, ledger, clock }, { targets: defineTargetRepos([{ repo: REPO, autonomous: true }]) });
});

let nextId = 1;

/** A Run that ended with `outcome` and gave up its Claim with nothing after it: the shape a stranding bug leaves. */
async function strand(ticket: number, outcome?: RunOutcome, task: Trigger["task"] = "implement") {
  const claim = await ledger.claim({ id: `strand-${nextId++}`, repo: REPO, ticket, task }, clock.now());
  if (claim.outcome !== "claimed") throw new Error("expected a Claim");
  const run = claim.run;
  if (outcome) await ledger.recordOutcome({ runId: run.runId, repo: REPO, ticket, task, outcome, startedAt: run.startedAt, finishedAt: clock.now() });
  await ledger.release(run.runId, clock.now());
  await ledger.releaseSlot(run.runId);
  return run;
}

function latest(ticket: number) {
  return runner.started.filter((s) => s.ticket === ticket).at(-1)!;
}

/** Files a Ticket and carries it through explore, implement and a passing Verify, to its review Run. */
async function carryToReview(ticket: number, file: string) {
  github.fileTicket({ repo: REPO, number: ticket, title: `Ticket ${ticket}`, author: COLLABORATOR, at: clock.now() });
  clock.advance(30_000);
  await core.poll();
  runner.reportExplore(latest(ticket).runId, { findings: "Easy.", next: "implement" });
  await core.runFinished({ runId: latest(ticket).runId });
  const implement = latest(ticket);
  github.defineCommit({ repo: REPO, sha: runner.commitFor(implement.runId), files: { [file]: "fixed" } });
  await core.runFinished({ runId: implement.runId });
  await core.runFinished({ runId: latest(ticket).runId }); // Verify
  expect(latest(ticket).task).toBe("review");
  return implement;
}

describe("the sweep's stranded-Ticket check (#38)", () => {
  it("reports a Ticket left with no Run for 30 minutes after an outcome that called for another Run", async () => {
    const run = await strand(42, "pr-opened");

    clock.advance(STRANDED_AFTER_MS - 60_000);
    expect((await core.sweep()).stranded).toBeUndefined();

    clock.advance(60_000);
    expect((await core.sweep()).stranded).toEqual([{ event: "stranded-ticket", repo: REPO, ticket: 42, runId: run.runId, outcome: "pr-opened", idleMinutes: 30 }]);
    // It only reports: a human looks, so it says so again at the next sweep until someone does.
    clock.advance(5 * 60_000);
    expect((await core.sweep()).stranded).toHaveLength(1);
  });

  it("reports one whose last Run recorded no outcome at all", async () => {
    const run = await strand(42);
    clock.advance(STRANDED_AFTER_MS);
    const [stranded] = (await core.sweep()).stranded!;
    expect(stranded).toMatchObject({ ticket: 42, runId: run.runId });
    expect(stranded).not.toHaveProperty("outcome");
  });

  it.each<RunOutcome>(["merged", "ready-for-review", "escalated", "merge-refused", "push-refused"])("never reports a Ticket whose last outcome was %s, and forgets it", async (outcome) => {
    await strand(42, outcome);
    clock.advance(STRANDED_AFTER_MS);
    expect((await core.sweep()).stranded).toBeUndefined();
    expect(await ledger.listIdleTickets()).toEqual([]);
  });

  it("never reports a Ticket whose PR waits its turn in the merge lane", async () => {
    // A and B both pass Verify. main moves, so A's review sends it into the lane, whose Verify of A holds the turn.
    // B's review passes meanwhile: B waits in the lane with no Run, which is fine for as long as A's turn lasts.
    await carryToReview(1, "src/a.ts");
    await carryToReview(2, "src/b.ts");
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await core.runFinished({ runId: latest(1).runId });
    const laneVerify = latest(1);
    expect(laneVerify.task).toBe("verify");
    await core.runFinished({ runId: latest(2).runId });
    expect(ledger.outcomes.at(-1)).toMatchObject({ ticket: 2, outcome: "merge-queued" });

    for (let minute = 0; minute <= STRANDED_AFTER_MS / 60_000; minute += 4) {
      clock.advance(4 * 60_000);
      await core.runHeartbeat({ runId: laneVerify.runId });
      expect((await core.sweep()).stranded).toBeUndefined();
    }
  });

  it("reports a merge-queued Ticket that isn't in the lane after all", async () => {
    await strand(42, "merge-queued", "review");
    clock.advance(STRANDED_AFTER_MS);
    expect((await core.sweep()).stranded).toEqual([expect.objectContaining({ ticket: 42, outcome: "merge-queued" })]);
  });

  it("stops reporting a Ticket once it has a Run again", async () => {
    await strand(42, "changes-requested");
    clock.advance(STRANDED_AFTER_MS);
    expect((await core.sweep()).stranded).toHaveLength(1);

    await ledger.claim({ id: "a-human-retries", repo: REPO, ticket: 42, task: "rework" }, clock.now());
    expect((await core.sweep()).stranded).toBeUndefined();
  });

  it("leaves nothing to report for a Ticket the factory carries all the way to a merge", async () => {
    const implement = await carryToReview(42, "src/widget.ts");
    await core.runFinished({ runId: latest(42).runId }); // review
    expect(github.branchHead(REPO, "main")).toBe(runner.commitFor(implement.runId));

    clock.advance(STRANDED_AFTER_MS);
    expect((await core.sweep()).stranded).toBeUndefined();
    expect(await ledger.listIdleTickets()).toEqual([]);
  });
});
