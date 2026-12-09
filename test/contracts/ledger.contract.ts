// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Shared Ledger contract: every LedgerPort implementation (the in-memory fake, the DynamoDB adapter) must pass it.
// It drives the Ledger only through the port, so it holds for any implementation.
import { beforeEach, describe, expect, it } from "vitest";
import type { LedgerPort, RunOutcome, RunOutcomeRecord, RunRecord, Trigger } from "../../src/core/ports.js";

const REPO = "factory-org/target";
const T0 = new Date("2026-12-01T12:00:00Z");
const at = (s: number) => new Date(T0.getTime() + s * 1_000);

let nextId = 1;
const OTHER_REPO = "factory-org/other";

function trigger(ticket: number, id = `contract-evt-${nextId++}`, repo = REPO): Trigger {
  return { id, repo, ticket, task: "implement" };
}

async function claimedRunId(ledger: LedgerPort, t: Trigger, now = T0): Promise<string> {
  const result = await ledger.claim(t, now);
  if (result.outcome !== "claimed") throw new Error(`expected a Claim, got ${result.outcome}`);
  return result.run.runId;
}

export function describeLedgerContract(name: string, makeLedger: () => LedgerPort | Promise<LedgerPort>): void {
  describe(`Ledger contract: ${name}`, () => {
    let ledger: LedgerPort;

    beforeEach(async () => {
      ledger = await makeLedger();
    });

    describe("Claims", () => {
      it("claims an unclaimed Ticket for a Run carrying the Trigger", async () => {
        const t = trigger(1);
        const result = await ledger.claim(t, T0);

        expect(result).toMatchObject({ outcome: "claimed", run: { repo: REPO, ticket: 1, task: "implement", triggers: [t], startedAt: T0 } });
        if (result.outcome !== "claimed") return;
        expect(await ledger.getRun(result.run.runId)).toEqual(result.run);
      });

      it("drops a Trigger it has already seen", async () => {
        const t = trigger(1);
        await ledger.claim(t, T0);
        expect(await ledger.claim(t, at(1))).toEqual({ outcome: "duplicate" });
      });

      it("drops a duplicate even after the Run it started was released", async () => {
        const t = trigger(1);
        await ledger.release(await claimedRunId(ledger, t), T0);
        expect(await ledger.claim(t, at(1))).toEqual({ outcome: "duplicate" });
      });

      it("knows a Trigger once it has claimed, coalesced or released it, and not before (#24)", async () => {
        const first = trigger(1);
        const coalesced = trigger(1);
        const unseen = trigger(1);
        expect(await ledger.hasTrigger(first.id)).toBe(false);
        const runId = await claimedRunId(ledger, first);
        await ledger.claim(coalesced, at(1));
        await ledger.release(runId, T0);

        expect(await ledger.hasTrigger(first.id)).toBe(true);
        expect(await ledger.hasTrigger(coalesced.id)).toBe(true);
        expect(await ledger.hasTrigger(unseen.id)).toBe(false);
      });

      it("gives each Ticket its own Claim", async () => {
        await ledger.claim(trigger(1), T0);
        expect(await ledger.claim(trigger(2), T0)).toMatchObject({ outcome: "claimed", run: { ticket: 2 } });
      });

      it("lets a new Run claim the Ticket once the Claim is released", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        expect(await ledger.claim(trigger(1), at(1))).toMatchObject({ outcome: "claimed" });
      });

      it("never releases another Run's Claim", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        await ledger.release(first, T0);
        const second = await claimedRunId(ledger, trigger(1), at(1));

        await ledger.release(first, T0); // late or repeated release of the old Run
        expect(await ledger.claim(trigger(1), at(2))).toEqual({ outcome: "coalesced" });
        await ledger.release(second, T0);
      });
    });

    describe("idle Tickets, for the stranded-Ticket check (#38)", () => {
      it("records a Ticket as idle when its Claim is released, with the Run and the time", async () => {
        const runId = await claimedRunId(ledger, trigger(1));
        expect(await ledger.listIdleTickets()).toEqual([]);
        await ledger.release(runId, at(5));
        expect(await ledger.listIdleTickets()).toEqual([{ repo: REPO, ticket: 1, runId, since: at(5) }]);
      });

      it("forgets an idle Ticket in the write that claims it again, by a new Claim or a follow-up", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        await claimedRunId(ledger, trigger(1), at(1));
        expect(await ledger.listIdleTickets()).toEqual([]);

        const first = await claimedRunId(ledger, trigger(2));
        await ledger.claim(trigger(2), at(1)); // coalesced
        await ledger.release(first, at(2));
        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 2 }, at(3))).toBeDefined();
        expect(await ledger.listIdleTickets()).toEqual([]);
      });

      it("records nothing for a release that frees no Claim", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        await ledger.release(first, T0);
        const second = await claimedRunId(ledger, trigger(1), at(1));
        await ledger.release(first, at(2)); // late or repeated release of the old Run
        expect(await ledger.listIdleTickets()).toEqual([]);
        await ledger.release(second, at(3));
        expect(await ledger.listIdleTickets()).toEqual([{ repo: REPO, ticket: 1, runId: second, since: at(3) }]);
      });

      it("forgets an idle Ticket only for the Run that left it, so a newer release isn't lost", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        await ledger.release(first, T0);
        const second = await claimedRunId(ledger, trigger(1), at(1));
        await ledger.release(second, at(2));

        await ledger.forgetIdleTicket({ repo: REPO, ticket: 1 }, first);
        expect((await ledger.listIdleTickets()).map((t) => t.runId)).toEqual([second]);
        await ledger.forgetIdleTicket({ repo: REPO, ticket: 1 }, second);
        expect(await ledger.listIdleTickets()).toEqual([]);
        await ledger.forgetIdleTicket({ repo: REPO, ticket: 1 }, second); // already gone
      });

      it("keeps idle Tickets per repo and Ticket", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        await ledger.release(await claimedRunId(ledger, trigger(1, undefined, OTHER_REPO)), T0);
        await ledger.release(await claimedRunId(ledger, trigger(2)), T0);
        const idle = (await ledger.listIdleTickets()).map((t) => `${t.repo}#${t.ticket}`).sort();
        expect(idle).toEqual([`${OTHER_REPO}#1`, `${REPO}#1`, `${REPO}#2`]);
      });
    });

    describe("coalescing", () => {
      it("stores Triggers that arrive while the Ticket is Claimed", async () => {
        await claimedRunId(ledger, trigger(1));
        expect(await ledger.claim(trigger(1), at(1))).toEqual({ outcome: "coalesced" });
      });

      it("drops a duplicate of a coalesced Trigger", async () => {
        await claimedRunId(ledger, trigger(1));
        const late = trigger(1);
        await ledger.claim(late, at(1));
        expect(await ledger.claim(late, at(2))).toEqual({ outcome: "duplicate" });
      });

      it("has no follow-up while the Run is still active", async () => {
        await claimedRunId(ledger, trigger(1));
        await ledger.claim(trigger(1), at(1));
        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(2))).toBeUndefined();
      });

      it("has no follow-up when nothing was coalesced", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(2))).toBeUndefined();
      });

      it("claims exactly one follow-up Run carrying every coalesced Trigger, in arrival order", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        const coalesced = [trigger(1), trigger(1), trigger(1)];
        for (const [i, t] of coalesced.entries()) await ledger.claim(t, at(i + 1));
        await ledger.release(first, T0);

        const followUp = await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(10));
        expect(followUp).toMatchObject({ repo: REPO, ticket: 1, task: "implement", triggers: coalesced, startedAt: at(10) });
        expect(followUp!.runId).not.toBe(first);
        expect(await ledger.getRun(followUp!.runId)).toEqual(followUp);

        // The follow-up holds the Claim and consumed the Triggers.
        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(11))).toBeUndefined();
        expect(await ledger.claim(trigger(1), at(12))).toEqual({ outcome: "coalesced" });
      });

      it("keeps coalesced Triggers per Ticket", async () => {
        const one = await claimedRunId(ledger, trigger(1));
        await claimedRunId(ledger, trigger(2));
        const forOne = trigger(1);
        await ledger.claim(forOne, at(1));
        await ledger.claim(trigger(2), at(1));
        await ledger.release(one, T0);

        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(2))).toMatchObject({ triggers: [forOne] });
      });

      it("folds coalesced Triggers into a new Claim that wins the race against the follow-up", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        const coalesced = trigger(1);
        await ledger.claim(coalesced, at(1));
        await ledger.release(first, T0);

        const racing = trigger(1);
        const result = await ledger.claim(racing, at(2)); // arrives between release and claimFollowUp
        expect(result).toMatchObject({ outcome: "claimed", run: { triggers: [coalesced, racing] } });
        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(3))).toBeUndefined();
      });
    });

    describe("the Run count", () => {
      it("numbers every Run of a Ticket, follow-ups included, from 1", async () => {
        const first = await ledger.claim(trigger(1), T0);
        expect(first).toMatchObject({ outcome: "claimed", run: { runNumber: 1 } });
        if (first.outcome !== "claimed") return;
        await ledger.claim(trigger(1), at(1)); // coalesced
        await ledger.release(first.run.runId, T0);

        const followUp = await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(2));
        expect(followUp).toMatchObject({ runNumber: 2 });
        await ledger.release(followUp!.runId, T0);

        expect(await ledger.claim(trigger(1), at(3))).toMatchObject({ outcome: "claimed", run: { runNumber: 3 } });
      });

      it("counts each Ticket's Runs separately", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        expect(await ledger.claim(trigger(2), at(1))).toMatchObject({ outcome: "claimed", run: { runNumber: 1 } });
      });

      it("starts the count over at a Trigger that resets it", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        await ledger.release(await claimedRunId(ledger, trigger(1), at(1)), T0);

        const reset = { ...trigger(1), resetsRunCount: true } as const;
        expect(await ledger.claim(reset, at(2))).toMatchObject({ outcome: "claimed", run: { runNumber: 1 } });
      });

      it("starts the count over at a resetting Trigger that was coalesced, so its follow-up is Run 1", async () => {
        const active = await claimedRunId(ledger, trigger(1));
        await ledger.claim({ ...trigger(1), resetsRunCount: true }, at(1));
        await ledger.release(active, T0);

        expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(2))).toMatchObject({ runNumber: 1 });
      });

      it("doesn't reset the count for a duplicate of a resetting Trigger", async () => {
        const reset = { ...trigger(1), resetsRunCount: true } as const;
        await ledger.release(await claimedRunId(ledger, reset), T0);
        await ledger.release(await claimedRunId(ledger, trigger(1), at(1)), T0);
        await ledger.claim(reset, at(2)); // seen again by an overlapping poll

        expect(await ledger.claim(trigger(1), at(3))).toMatchObject({ outcome: "claimed", run: { runNumber: 3 } });
      });

      it("records the number on the Run", async () => {
        await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
        const second = await claimedRunId(ledger, trigger(1), at(1));
        expect(await ledger.getRun(second)).toMatchObject({ runNumber: 2 });
      });

      describe("Runs the merge lane causes (ADR-0010)", () => {
        const laneTrigger = (ticket: number): Trigger => ({ ...trigger(ticket), task: "verify", laneRun: true });

        it("counts them toward the lane's own count, leaving the Ticket's as it was", async () => {
          await ledger.release(await claimedRunId(ledger, trigger(1)), T0);
          const lane1 = await ledger.claim(laneTrigger(1), at(1));
          expect(lane1).toMatchObject({ outcome: "claimed", run: { runNumber: 1, laneRunNumber: 1 } });
          await ledger.release((lane1 as { run: RunRecord }).run.runId, T0);
          const lane2 = await ledger.claim(laneTrigger(1), at(2));
          expect(lane2).toMatchObject({ outcome: "claimed", run: { runNumber: 1, laneRunNumber: 2 } });
          await ledger.release((lane2 as { run: RunRecord }).run.runId, T0);

          const next = await ledger.claim(trigger(1), at(3));
          expect(next).toMatchObject({ outcome: "claimed", run: { runNumber: 2 } });
          expect((next as { run: RunRecord }).run.laneRunNumber).toBeUndefined();
          expect(await ledger.getRun((next as { run: RunRecord }).run.runId)).not.toHaveProperty("laneRunNumber");
          expect(await ledger.getRun((lane2 as { run: RunRecord }).run.runId)).toMatchObject({ laneRunNumber: 2 });
        });

        it("counts a follow-up toward the Ticket's count unless every Trigger it carries is the lane's", async () => {
          const active = await claimedRunId(ledger, trigger(1));
          await ledger.claim(laneTrigger(1), at(1));
          await ledger.claim(trigger(1), at(2)); // a PR comment, say, coalesced with it
          await ledger.release(active, T0);
          const mixed = (await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(3)))!;
          expect(mixed).toMatchObject({ runNumber: 2 });
          expect(mixed.laneRunNumber).toBeUndefined();

          await ledger.claim(laneTrigger(1), at(4));
          await ledger.release(mixed.runId, T0);
          expect(await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(5))).toMatchObject({ runNumber: 2, laneRunNumber: 1 });
        });

        it("starts the lane's count over too at a Trigger that resets the count", async () => {
          await ledger.release(await claimedRunId(ledger, laneTrigger(1)), T0);
          await ledger.release(await claimedRunId(ledger, laneTrigger(1), at(1)), T0);
          await ledger.release(await claimedRunId(ledger, { ...trigger(1), resetsRunCount: true }, at(2)), T0);

          expect(await ledger.claim(laneTrigger(1), at(3))).toMatchObject({ outcome: "claimed", run: { runNumber: 1, laneRunNumber: 1 } });
        });
      });
    });

    describe("each repo's share of the slots", () => {
      it("caps a repo at its share, queueing its next Run as over its share, while other repos still get slots", async () => {
        const a1 = await claimedRunId(ledger, trigger(1));
        const a2 = await claimedRunId(ledger, trigger(2));
        const a3 = await claimedRunId(ledger, trigger(3));
        const b1 = await claimedRunId(ledger, trigger(1, undefined, OTHER_REPO));

        expect(await ledger.acquireSlot(a1, 4, T0, 2)).toBe("acquired");
        expect(await ledger.acquireSlot(a2, 4, T0, 2)).toBe("acquired");
        expect(await ledger.acquireSlot(a3, 4, at(1), 2)).toBe("over-share");
        expect(await ledger.acquireSlot(b1, 4, at(2), 2)).toBe("acquired");
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([a3]);
      });

      it("reports a full factory as queued, even for a repo that is also at its share", async () => {
        const a1 = await claimedRunId(ledger, trigger(1));
        const a2 = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(a1, 1, T0, 1);

        expect(await ledger.acquireSlot(a2, 1, T0, 1)).toBe("queued");
      });

      it("frees the repo's share when one of its slots is released", async () => {
        const a1 = await claimedRunId(ledger, trigger(1));
        const a2 = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(a1, 4, T0, 1);
        expect(await ledger.acquireSlot(a2, 4, T0, 1)).toBe("over-share");

        await ledger.releaseSlot(a1);
        await ledger.releaseSlot(a1); // idempotent: frees the share once

        expect(await ledger.acquireSlot(a2, 4, at(1), 1)).toBe("acquired");
        expect(await ledger.listQueued()).toEqual([]);
      });

      it("never lets racing Runs of one repo take more than its share", async () => {
        const runs = [];
        for (const n of [1, 2, 3, 4, 5, 6]) runs.push(await claimedRunId(ledger, trigger(n)));

        const results = await Promise.all(runs.map((run) => ledger.acquireSlot(run, 10, T0, 2)));

        expect(results.filter((r) => r === "acquired")).toHaveLength(2);
        expect(results.filter((r) => r === "over-share")).toHaveLength(4);
        expect(await ledger.listRunning()).toHaveLength(2);
      });

      it("counts every slot toward the repo, whether or not a share was given", async () => {
        const a1 = await claimedRunId(ledger, trigger(1));
        const a2 = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(a1, 4, T0);

        expect(await ledger.acquireSlot(a2, 4, T0, 1)).toBe("over-share");
      });
    });

    describe("queueing a Run as it is claimed (ADR-0016)", () => {
      it("queues each new Run in the write that claims it, oldest first, and nothing for a coalesced or duplicate Trigger", async () => {
        const t = trigger(1);
        const first = await claimedRunId(ledger, t);
        const second = await claimedRunId(ledger, trigger(2), at(1));
        await ledger.claim(trigger(1), at(2)); // coalesced
        await ledger.claim(t, at(3)); // duplicate

        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([first, second]);
      });

      it("keeps a poll's Claims in the order it made them, though they share a time", async () => {
        const runs = [];
        for (const n of [1, 2, 3, 4]) runs.push(await claimedRunId(ledger, trigger(n), T0));
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual(runs);
      });

      it("queues a follow-up in the write that claims it", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        await ledger.acquireSlot(first, 2, T0);
        await ledger.claim(trigger(1), at(1)); // coalesced
        await ledger.release(first, T0);
        await ledger.releaseSlot(first);

        const followUp = await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(2));
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([followUp!.runId]);
      });

      it("takes a Run out of the queue as it takes a slot, and keeps the place of one that finds none", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        const second = await claimedRunId(ledger, trigger(2), at(1));
        const third = await claimedRunId(ledger, trigger(3), at(2));

        expect(await ledger.acquireSlot(second, 1, at(3))).toBe("acquired");
        expect(await ledger.acquireSlot(third, 1, at(4))).toBe("queued");
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([first, third]);
        expect((await ledger.listRunning()).map((r) => r.run.runId)).toEqual([second]);
      });

      it("drops a Run that never got a slot from the queue when its slot is released", async () => {
        const run = await claimedRunId(ledger, trigger(1));
        await ledger.release(run, T0);
        await ledger.releaseSlot(run);
        expect(await ledger.listQueued()).toEqual([]);
      });
    });

    describe("holding a Run in the queue without a slot (ADR-0011)", () => {
      it("queues a Claimed Run in order, keeps its place if queued again, and lets acquireSlot take it out", async () => {
        const first = await claimedRunId(ledger, trigger(1));
        const second = await claimedRunId(ledger, trigger(2));
        await ledger.enqueue(first, T0);
        await ledger.enqueue(second, at(1));
        await ledger.enqueue(first, at(2));
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([first, second]);

        expect(await ledger.acquireSlot(first, 2, at(3))).toBe("acquired");
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([second]);
      });

      it("never queues a Run that holds a slot", async () => {
        const run = await claimedRunId(ledger, trigger(1));
        await ledger.acquireSlot(run, 2, T0);
        await ledger.enqueue(run, at(1));
        expect(await ledger.listQueued()).toEqual([]);
      });
    });

    describe("the GitHub write budget (ADR-0011)", () => {
      const policy = { spacingMs: 1_000, maxWaitMs: 20_000 };

      it("has none before the first write, then counts each write and the next free send time", async () => {
        expect(await ledger.writeBudget()).toBeUndefined();
        expect(await ledger.reserveWrite(T0, policy)).toEqual({ reserved: true, sendAt: T0 });
        expect(await ledger.reserveWrite(T0, policy)).toEqual({ reserved: true, sendAt: at(1) });
        expect(await ledger.writeBudget()).toEqual({ nextSendAt: at(2), buckets: [{ start: T0, used: 2 }] });
      });

      it("counts writes per 5-minute bucket, and forgets buckets no hour can hold any more", async () => {
        await ledger.reserveWrite(T0, policy);
        await ledger.reserveWrite(at(6 * 60), policy);
        await ledger.reserveWrite(at(66 * 60), policy);
        expect(await ledger.writeBudget()).toEqual({
          nextSendAt: at(66 * 60 + 1),
          buckets: [
            { start: at(5 * 60), used: 1 },
            { start: at(65 * 60), used: 1 },
          ],
        });
      });

      it("gives racing writers distinct send times, one spacing apart", async () => {
        const results = await Promise.all(Array.from({ length: 8 }, () => ledger.reserveWrite(T0, policy)));
        const sends = results.map((r) => (r.reserved ? r.sendAt.getTime() - T0.getTime() : -1)).sort((a, b) => a - b);
        expect(sends).toEqual([0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000]);
        expect(await ledger.writeBudget()).toEqual({ nextSendAt: at(8), buckets: [{ start: T0, used: 8 }] });
      });

      it("refuses, counting nothing, a write that would wait too long or go over the hourly budget", async () => {
        for (let i = 0; i < 3; i++) await ledger.reserveWrite(T0, policy);
        expect(await ledger.reserveWrite(T0, { ...policy, maxWaitMs: 3_000 })).toEqual({ reserved: true, sendAt: at(3) });
        expect(await ledger.reserveWrite(T0, { ...policy, maxWaitMs: 3_000 })).toEqual({ reserved: false, reason: "backlog", retryAt: at(1) });
        expect(await ledger.reserveWrite(T0, { ...policy, hourlyBudget: 4 })).toMatchObject({ reserved: false, reason: "hourly-budget" });
        expect(await ledger.writeBudget()).toEqual({ nextSendAt: at(4), buckets: [{ start: T0, used: 4 }] });
      });

      it("pushes the next free send time out, never back, so every writer waits", async () => {
        await ledger.pushBackWrites(at(60));
        expect(await ledger.reserveWrite(T0, { ...policy, maxWaitMs: 120_000 })).toEqual({ reserved: true, sendAt: at(60) });
        await ledger.pushBackWrites(at(30));
        expect(await ledger.writeBudget()).toEqual({ nextSendAt: at(61), buckets: [{ start: T0, used: 1 }] });
      });
    });

    describe("concurrency slots", () => {
      it("never lets racing Runs take more than the cap", async () => {
        const runs = [];
        for (const n of [1, 2, 3, 4, 5]) runs.push(await claimedRunId(ledger, trigger(n)));

        const results = await Promise.all(runs.map((run) => ledger.acquireSlot(run, 2, T0)));

        expect(results.filter((r) => r === "acquired")).toHaveLength(2);
        expect(results.filter((r) => r === "queued")).toHaveLength(3);
      });

      it("grants slots up to the cap, then queues rather than rejects", async () => {
        const runs = [];
        for (const n of [1, 2, 3]) runs.push(await claimedRunId(ledger, trigger(n)));

        expect(await ledger.acquireSlot(runs[0]!, 2, T0)).toBe("acquired");
        expect(await ledger.acquireSlot(runs[1]!, 2, T0)).toBe("acquired");
        expect(await ledger.acquireSlot(runs[2]!, 2, T0)).toBe("queued");
        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([runs[2]]);
      });

      it("never grants one Run two slots", async () => {
        const run = await claimedRunId(ledger, trigger(1));
        await ledger.acquireSlot(run, 2, T0);
        expect(await ledger.acquireSlot(run, 2, at(1))).toBe("held");

        const other = await claimedRunId(ledger, trigger(2));
        expect(await ledger.acquireSlot(other, 2, at(1))).toBe("acquired"); // the repeat didn't use the second slot
      });

      it("queues a Run once however often it asks, and lists the queue oldest first", async () => {
        const runs = [];
        for (const n of [1, 2, 3]) runs.push(await claimedRunId(ledger, trigger(n)));
        await ledger.acquireSlot(runs[0]!, 1, T0);

        await ledger.acquireSlot(runs[1]!, 1, at(1));
        await ledger.acquireSlot(runs[2]!, 1, at(2));
        await ledger.acquireSlot(runs[1]!, 1, at(3));

        expect((await ledger.listQueued()).map((r) => r.runId)).toEqual([runs[1], runs[2]]);
      });

      it("gives a released slot to a queued Run, which then leaves the queue", async () => {
        const holder = await claimedRunId(ledger, trigger(1));
        const waiter = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(holder, 1, T0);
        await ledger.acquireSlot(waiter, 1, T0);

        await ledger.releaseSlot(holder);

        expect(await ledger.acquireSlot(waiter, 1, at(1))).toBe("acquired");
        expect(await ledger.listQueued()).toEqual([]);
      });

      it("releases idempotently and never frees another Run's slot", async () => {
        const holder = await claimedRunId(ledger, trigger(1));
        const never = await claimedRunId(ledger, trigger(2));
        const waiter = await claimedRunId(ledger, trigger(3));
        await ledger.acquireSlot(holder, 1, T0);

        await ledger.releaseSlot(never); // held no slot
        expect(await ledger.acquireSlot(waiter, 1, T0)).toBe("queued");

        await ledger.releaseSlot(holder);
        await ledger.releaseSlot(holder);
        expect(await ledger.acquireSlot(waiter, 1, at(1))).toBe("acquired");
        expect(await ledger.acquireSlot(never, 1, at(1))).toBe("queued");
      });

      it("drops a Run from the queue when its slot is released before it got one", async () => {
        const holder = await claimedRunId(ledger, trigger(1));
        const waiter = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(holder, 1, T0);
        await ledger.acquireSlot(waiter, 1, T0);

        await ledger.releaseSlot(waiter);
        expect(await ledger.listQueued()).toEqual([]);
      });
    });

    describe("heartbeats", () => {
      it("lists slot-holding Runs, last seen when they took the slot", async () => {
        const run = await claimedRunId(ledger, trigger(1));
        const queued = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(run, 1, at(5));
        await ledger.acquireSlot(queued, 1, at(5));

        const running = await ledger.listRunning();
        expect(running).toHaveLength(1);
        expect(running[0]).toMatchObject({ run: { runId: run, ticket: 1 }, lastSeenAt: at(5) });
      });

      it("moves last seen forward on each heartbeat", async () => {
        const run = await claimedRunId(ledger, trigger(1));
        await ledger.acquireSlot(run, 1, T0);
        await ledger.heartbeat(run, at(30));
        await ledger.heartbeat(run, at(60));

        expect(await ledger.listRunning()).toEqual([expect.objectContaining({ lastSeenAt: at(60) })]);
      });

      it("records on the Run when it took its slot and when its first heartbeat came, and keeps both (#19)", async () => {
        const run = await claimedRunId(ledger, trigger(1));
        const queued = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(run, 1, at(5));
        await ledger.acquireSlot(queued, 1, at(6)); // full: no slot, so no time
        await ledger.heartbeat(queued, at(7)); // no slot: ignored
        await ledger.heartbeat(run, at(20));
        await ledger.heartbeat(run, at(50)); // later heartbeats don't move it

        expect(await ledger.getLedgerRecord(run)).toMatchObject({ startedAt: T0, slotAcquiredAt: at(5), runnerStartedAt: at(20) });
        const waiting = await ledger.getLedgerRecord(queued);
        expect(waiting?.slotAcquiredAt).toBeUndefined();
        expect(waiting?.runnerStartedAt).toBeUndefined();

        await ledger.releaseSlot(run);
        await ledger.acquireSlot(queued, 1, at(60));
        await ledger.recordOutcome({ runId: run, repo: REPO, ticket: 1, task: "implement", outcome: "pr-opened", startedAt: T0, finishedAt: at(70) });
        expect(await ledger.getLedgerRecord(run)).toMatchObject({ outcome: "pr-opened", slotAcquiredAt: at(5), runnerStartedAt: at(20) });
        expect(await ledger.getLedgerRecord(queued)).toMatchObject({ slotAcquiredAt: at(60) });
      });

      it("ignores heartbeats from Runs that hold no slot", async () => {
        const holder = await claimedRunId(ledger, trigger(1));
        const queued = await claimedRunId(ledger, trigger(2));
        await ledger.acquireSlot(holder, 1, T0);
        await ledger.acquireSlot(queued, 1, T0);
        await ledger.heartbeat(queued, at(30));
        await ledger.releaseSlot(holder);
        await ledger.heartbeat(holder, at(40)); // reclaimed Run still sending heartbeats

        expect(await ledger.listRunning()).toEqual([]);
      });
    });

    describe("the poll cursor (ADR-0007)", () => {
      it("has no cursor before the first poll, then remembers where the next poll reads from", async () => {
        expect(await ledger.pollFrom()).toBeUndefined();
        await ledger.advancePollFrom(at(60));
        expect(await ledger.pollFrom()).toEqual(at(60));
        await ledger.advancePollFrom(at(120));
        expect(await ledger.pollFrom()).toEqual(at(120));
      });

      it("never moves the cursor back, so a slow poll can't undo a later one", async () => {
        await ledger.advancePollFrom(at(120));
        await ledger.advancePollFrom(at(60));
        await ledger.advancePollFrom(at(120));
        expect(await ledger.pollFrom()).toEqual(at(120));
      });
    });

    describe("the merge lane (ADR-0008)", () => {
      const entry = (ticket: number, headSha = `head-${ticket}`, repo = REPO) => ({ repo, ticket, pr: 1000 + ticket, headSha, prUrl: `https://github.com/${repo}/pull/${1000 + ticket}` });

      it("gives the turn to the oldest entry, and to no one else while it is held", async () => {
        expect(await ledger.takeMergeTurn(REPO, at(0))).toBeUndefined(); // an empty lane
        await ledger.enqueueMerge(entry(2), at(1));
        await ledger.enqueueMerge(entry(1), at(2));

        const turn = await ledger.takeMergeTurn(REPO, at(3));
        expect(turn).toMatchObject({ entry: entry(2), since: at(3) });
        expect(turn!.runId).toBeUndefined();
        expect(await ledger.takeMergeTurn(REPO, at(4))).toBeUndefined();
        expect(await ledger.mergeTurn(REPO)).toEqual(turn);
      });

      it("never gives the turn to two racing takers", async () => {
        for (const t of [1, 2, 3]) await ledger.enqueueMerge(entry(t), at(t));
        const turns = await Promise.all([1, 2, 3, 4].map(() => ledger.takeMergeTurn(REPO, at(10))));
        expect(turns.filter(Boolean)).toHaveLength(1);
        expect(turns.find(Boolean)!.entry.ticket).toBe(1);
      });

      it("updates an entry in place, keeping its position, and shows the update on the turn", async () => {
        await ledger.enqueueMerge(entry(1), at(1));
        await ledger.enqueueMerge(entry(2), at(2));
        await ledger.takeMergeTurn(REPO, at(3));
        await ledger.enqueueMerge(entry(1, "merge-1"), at(4));

        expect((await ledger.mergeTurn(REPO))!.entry.headSha).toBe("merge-1");
        await ledger.endMergeTurn(REPO, 1, "stay", at(5)); // keeps its place
        expect((await ledger.takeMergeTurn(REPO, at(5)))!.entry).toEqual(entry(1, "merge-1"));
      });

      it("ends a turn only for the Ticket holding it, and lets the entry leave or stay", async () => {
        await ledger.enqueueMerge(entry(1), at(1));
        await ledger.enqueueMerge(entry(2), at(2));
        await ledger.takeMergeTurn(REPO, at(3));

        await ledger.endMergeTurn(REPO, 2, "leave", at(3)); // not the holder: nothing happens
        expect((await ledger.mergeTurn(REPO))!.entry.ticket).toBe(1);

        await ledger.endMergeTurn(REPO, 1, "leave", at(4));
        expect(await ledger.mergeTurn(REPO)).toBeUndefined();
        expect((await ledger.takeMergeTurn(REPO, at(4)))!.entry.ticket).toBe(2);
        await ledger.endMergeTurn(REPO, 2, "leave", at(5));
        expect(await ledger.takeMergeTurn(REPO, at(5))).toBeUndefined();
      });

      describe("a PR away in a lane round, and PRs waiting behind it (ADR-0010)", () => {
        const states = async () => (await ledger.listMergeLane(REPO)).map((e) => [e.entry.ticket, e.state]);

        it("lists the lane's entries oldest first, with their state", async () => {
          expect(await ledger.listMergeLane(REPO)).toEqual([]);
          await ledger.enqueueMerge(entry(2), at(1));
          await ledger.enqueueMerge(entry(1), at(2));
          expect(await ledger.listMergeLane(REPO)).toEqual([
            { entry: entry(2), state: "ready", since: at(1) },
            { entry: entry(1), state: "ready", since: at(2) },
          ]);
        });

        it("keeps an away entry's place but skips it, until enqueueing it again makes it ready in that place", async () => {
          for (const t of [1, 2, 3]) await ledger.enqueueMerge(entry(t), at(t));
          await ledger.takeMergeTurn(REPO, at(4));
          await ledger.endMergeTurn(REPO, 1, "away", at(5));

          expect(await ledger.listMergeLane(REPO)).toEqual([
            { entry: entry(1), state: "away", since: at(5) },
            { entry: entry(2), state: "ready", since: at(2) },
            { entry: entry(3), state: "ready", since: at(3) },
          ]);
          expect((await ledger.takeMergeTurn(REPO, at(6)))!.entry.ticket).toBe(2); // 1 is skipped
          await ledger.endMergeTurn(REPO, 2, "leave", at(7));

          await ledger.enqueueMerge(entry(1, "reworked-1"), at(8)); // back from its round, review passed again
          expect(await states()).toEqual([[1, "ready"], [3, "ready"]]);
          expect((await ledger.takeMergeTurn(REPO, at(9)))!.entry).toEqual(entry(1, "reworked-1")); // first again
        });

        it("skips a waiting entry while an older one is away, and gives it the turn once none is", async () => {
          for (const t of [1, 2, 3]) await ledger.enqueueMerge(entry(t), at(t));
          await ledger.takeMergeTurn(REPO, at(4));
          await ledger.endMergeTurn(REPO, 1, "away", at(4));
          await ledger.takeMergeTurn(REPO, at(5));
          await ledger.endMergeTurn(REPO, 2, "waiting", at(5));

          expect(await states()).toEqual([[1, "away"], [2, "waiting"], [3, "ready"]]);
          expect((await ledger.takeMergeTurn(REPO, at(6)))!.entry.ticket).toBe(3); // 2 waits for 1
          await ledger.endMergeTurn(REPO, 3, "leave", at(6));
          expect(await ledger.takeMergeTurn(REPO, at(7))).toBeUndefined(); // only 1 (away) and 2 (waiting) are left

          await ledger.enqueueMerge(entry(1, "reworked-1"), at(8));
          expect((await ledger.takeMergeTurn(REPO, at(9)))!.entry.ticket).toBe(1);
          await ledger.endMergeTurn(REPO, 1, "leave", at(9));
          expect((await ledger.takeMergeTurn(REPO, at(10)))!.entry.ticket).toBe(2); // nothing older is away now
          await ledger.endMergeTurn(REPO, 2, "stay", at(10));
          expect(await states()).toEqual([[2, "ready"]]);
        });

        it("doesn't hold a waiting entry back for a younger entry that is away", async () => {
          for (const t of [1, 2]) await ledger.enqueueMerge(entry(t), at(t));
          await ledger.takeMergeTurn(REPO, at(3));
          await ledger.endMergeTurn(REPO, 1, "away", at(3));
          await ledger.takeMergeTurn(REPO, at(4));
          await ledger.endMergeTurn(REPO, 2, "away", at(4));
          await ledger.enqueueMerge(entry(1), at(5));
          await ledger.takeMergeTurn(REPO, at(6));
          await ledger.endMergeTurn(REPO, 1, "waiting", at(6));

          expect(await states()).toEqual([[1, "waiting"], [2, "away"]]);
          expect((await ledger.takeMergeTurn(REPO, at(7)))!.entry.ticket).toBe(1);
        });

        it("drops an entry that leaves the lane, unless it holds the turn", async () => {
          for (const t of [1, 2]) await ledger.enqueueMerge(entry(t), at(t));
          await ledger.takeMergeTurn(REPO, at(3));

          expect(await ledger.leaveMergeLane(REPO, 1)).toBe(false); // its turn's end decides
          expect(await ledger.leaveMergeLane(REPO, 2)).toBe(true);
          expect(await ledger.leaveMergeLane(REPO, 2)).toBe(false); // already gone
          expect(await ledger.leaveMergeLane(REPO, 9)).toBe(false); // never there
          await ledger.endMergeTurn(REPO, 1, "away", at(4));
          expect(await ledger.leaveMergeLane(REPO, 1)).toBe(true);
          expect(await ledger.listMergeLane(REPO)).toEqual([]);
          expect(await ledger.listMergeLanes()).toEqual([]);
        });
      });

      it("records the lane's Verify Run on the turn, only for the holder", async () => {
        await ledger.enqueueMerge(entry(1), at(1));
        const turn = (await ledger.takeMergeTurn(REPO, at(2)))!;
        await ledger.setMergeTurnRun(REPO, 2, "run-x");
        expect((await ledger.mergeTurn(REPO))!.runId).toBeUndefined();
        await ledger.setMergeTurnRun(REPO, 1, "run-y");
        expect(await ledger.mergeTurn(REPO)).toEqual({ ...turn, runId: "run-y" });
      });

      it("gives each turn its own ID, even at the same moment", async () => {
        await ledger.enqueueMerge(entry(1), at(1));
        const a = (await ledger.takeMergeTurn(REPO, at(2)))!;
        await ledger.endMergeTurn(REPO, 1, "stay", at(2));
        const b = (await ledger.takeMergeTurn(REPO, at(2)))!;
        expect(a.id).not.toBe(b.id);
      });

      it("keeps one lane per repo, and lists the repos with entries or a turn", async () => {
        expect(await ledger.listMergeLanes()).toEqual([]);
        await ledger.enqueueMerge(entry(1), at(1));
        await ledger.enqueueMerge(entry(1, "h", OTHER_REPO), at(2));
        expect(await ledger.takeMergeTurn(REPO, at(3))).toMatchObject({ entry: { repo: REPO } });
        expect(await ledger.takeMergeTurn(OTHER_REPO, at(3))).toMatchObject({ entry: { repo: OTHER_REPO } });
        expect([...(await ledger.listMergeLanes())].sort()).toEqual([OTHER_REPO, REPO].sort());

        await ledger.endMergeTurn(REPO, 1, "leave", at(4));
        expect(await ledger.listMergeLanes()).toEqual([OTHER_REPO]);
      });
    });

    describe("the Ledger record of each Run", () => {
      const PR_URL = "https://github.com/factory-org/target/pull/7";
      const finish = (run: RunRecord, outcome: RunOutcome, finishedAt: Date, extra: Partial<RunOutcomeRecord> = {}) =>
        ledger.recordOutcome({ runId: run.runId, repo: run.repo, ticket: run.ticket, task: run.task, outcome, startedAt: run.startedAt, finishedAt, ...extra });
      const claimed = async (t: Trigger, now = T0): Promise<RunRecord> => {
        const result = await ledger.claim(t, now);
        if (result.outcome !== "claimed") throw new Error(`expected a Claim, got ${result.outcome}`);
        return result.run;
      };

      it("has a record for a claimed Run, with no outcome while it is in flight", async () => {
        const run = await claimed(trigger(1));

        const record = await ledger.getLedgerRecord(run.runId);

        expect(record).toEqual(run);
        expect(record).not.toHaveProperty("outcome");
      });

      it("records the outcome, PR link, finish time and duration on the Run's record", async () => {
        const run = await claimed(trigger(1));

        expect(await finish(run, "pr-opened", at(90), { prUrl: PR_URL })).toBe(true);

        expect(await ledger.getLedgerRecord(run.runId)).toEqual({ ...run, outcome: "pr-opened", prUrl: PR_URL, finishedAt: at(90), durationMs: 90_000 });
      });

      it("keeps the bundle of a Run whose work was kept", async () => {
        const run = await claimed(trigger(1));
        const bundle = { location: "s3://bucket/runs/r/commits.bundle", headSha: "a".repeat(40), baseSha: "b".repeat(40) };

        await finish(run, "stale", at(10), { bundle });

        expect(await ledger.getLedgerRecord(run.runId)).toMatchObject({ outcome: "stale", bundle });
      });

      it("keeps a Run's first outcome: a later one for the same Run is not recorded", async () => {
        const run = await claimed(trigger(1));
        await finish(run, "pr-opened", at(60), { prUrl: PR_URL });

        expect(await finish(run, "failed", at(120))).toBe(false);

        expect(await ledger.getLedgerRecord(run.runId)).toMatchObject({ outcome: "pr-opened", finishedAt: at(60), durationMs: 60_000 });
      });

      it("records exactly one of two racing outcomes for a Run", async () => {
        const run = await claimed(trigger(1));

        const results = await Promise.all([finish(run, "heartbeat-lost", at(30)), finish(run, "failed", at(30))]);

        expect(results.filter(Boolean)).toHaveLength(1);
        const winner = results[0] ? "heartbeat-lost" : "failed";
        expect(await ledger.getLedgerRecord(run.runId)).toMatchObject({ outcome: winner });
      });

      it("keeps each Run's record separately, follow-ups included", async () => {
        const first = await claimed(trigger(1));
        await ledger.claim(trigger(1), at(1)); // coalesced
        await finish(first, "pr-opened", at(60));
        await ledger.release(first.runId, T0);
        const followUp = (await ledger.claimFollowUp({ repo: REPO, ticket: 1 }, at(61)))!;

        expect(await ledger.getLedgerRecord(first.runId)).toMatchObject({ outcome: "pr-opened" });
        expect(await ledger.getLedgerRecord(followUp.runId)).toEqual(followUp);
      });

      it("has no record of, and records nothing for, an unknown Run", async () => {
        const run = await claimed(trigger(1));

        expect(await finish({ ...run, runId: "no-such-run" }, "failed", at(1))).toBe(false);

        expect(await ledger.getLedgerRecord("no-such-run")).toBeUndefined();
      });
    });
  });
}
