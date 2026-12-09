// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { createFactoryCore, defineTargetRepos, type TargetRepoEntry } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const BUSY = "factory-org/busy";
const QUIET = "factory-org/quiet";
const COLLABORATOR = "alice";

/** A factory with `maxConcurrentRuns` slots and these registry entries; each filed Ticket starts an explore Run. */
function factory(maxConcurrentRuns: number, entries: TargetRepoEntry[]) {
  const clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  const github = new FakeGitHub(clock);
  const runner = new FakeRunner();
  const ledger = new FakeLedger();
  const core = createFactoryCore({ github, runner, ledger, clock }, { maxConcurrentRuns, targets: defineTargetRepos(entries) });
  for (const { repo } of entries) github.addCollaborator(repo, COLLABORATOR);

  return {
    runner,
    ledger,
    /** Files Tickets one poll at a time, so they reach the Ledger in this order. */
    async file(...tickets: [repo: string, ticket: number][]) {
      for (const [repo, ticket] of tickets) {
        clock.advance(10 * 60_000); // past the previous poll's lookback, so each poll sees only the new Ticket
        github.fileTicket({ repo, number: ticket, title: `Ticket ${ticket}`, author: COLLABORATOR, at: clock.now() });
        clock.advance(1_000);
        await core.poll();
      }
    },
    /** Ends a Ticket's explore Run with an Escalation, so it frees its slot and hands off to nothing. */
    async finish(repo: string, ticket: number) {
      const run = runner.started.find((s) => s.repo === repo && s.ticket === ticket)!;
      runner.reportExplore(run.runId, { findings: "Needs a human.", next: "escalate", reason: "unclear" });
      await core.runFinished({ runId: run.runId });
    },
    started: () => runner.started.map((s) => `${s.repo === BUSY ? "busy" : "quiet"}#${s.ticket}`),
  };
}

describe("each Target repo's concurrency share", () => {
  it("holds a repo to ceil(share x the global cap) Runs, while another repo's Run still starts", async () => {
    const f = factory(4, [
      { repo: BUSY, autonomous: false, concurrencyShare: 0.4 }, // ceil(0.4 x 4) = 2 slots
      { repo: QUIET, autonomous: false, concurrencyShare: 0.5 },
    ]);

    await f.file([BUSY, 1], [BUSY, 2], [BUSY, 3], [QUIET, 1]);

    expect(f.started()).toEqual(["busy#1", "busy#2", "quiet#1"]);
    expect((await f.ledger.listQueued()).map((r) => `${r.repo}#${r.ticket}`)).toEqual([`${BUSY}#3`]);
  });

  it("gives every repo at least one slot, however small its share", async () => {
    const f = factory(4, [{ repo: BUSY, autonomous: false, concurrencyShare: 0.01 }]);

    await f.file([BUSY, 1], [BUSY, 2]);

    expect(f.started()).toEqual(["busy#1"]);
  });

  it("gives a freed slot to the oldest queued Run whose repo is under its share, skipping one at its share", async () => {
    const f = factory(2, [
      { repo: BUSY, autonomous: false, concurrencyShare: 0.5 }, // 1 slot
      { repo: QUIET, autonomous: false, concurrencyShare: 1 },
    ]);
    await f.file([BUSY, 1], [BUSY, 2], [QUIET, 1], [QUIET, 2]);
    expect(f.started()).toEqual(["busy#1", "quiet#1"]); // queue: busy#2 (over its share), quiet#2 (factory full)

    await f.finish(QUIET, 1);

    expect(f.started()).toEqual(["busy#1", "quiet#1", "quiet#2"]); // busy#2 is older, but busy is still at its share

    await f.finish(BUSY, 1);

    expect(f.started()).toEqual(["busy#1", "quiet#1", "quiet#2", "busy#2"]);
    expect(await f.ledger.listQueued()).toEqual([]);
  });

  it("drains queued Runs from several repos fairly as slots free up", async () => {
    const f = factory(2, [
      { repo: BUSY, autonomous: false, concurrencyShare: 0.5 },
      { repo: QUIET, autonomous: false, concurrencyShare: 0.5 },
    ]);
    await f.file([BUSY, 1], [BUSY, 2], [BUSY, 3], [QUIET, 1], [QUIET, 2]);
    expect(f.started()).toEqual(["busy#1", "quiet#1"]);

    await f.finish(BUSY, 1);
    expect(f.started().at(-1)).toBe("busy#2");
    await f.finish(QUIET, 1);
    expect(f.started().at(-1)).toBe("quiet#2");
    await f.finish(BUSY, 2);
    expect(f.started().at(-1)).toBe("busy#3");

    expect(await f.ledger.listQueued()).toEqual([]);
  });
});
