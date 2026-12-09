// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The paced writer (#27, ADR-0011): every write reserves a send time in the Ledger, reads pass through, a deferrable
// first write is deferred rather than wait long, and GitHub's rate limits push every writer back.
import { describe, expect, it } from "vitest";
import { GitHubRateLimitedError } from "../../src/adapters/github-app/installation-tokens.js";
import { GitHubWriteDeferred, pacedGitHub, WRITE_STEPS, type PacerLogEntry } from "../../src/adapters/github-app/paced-github.js";
import type { GitHubPort } from "../../src/core/ports.js";
import { writesInLastHour } from "../../src/core/write-budget.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const TICKET = { repo: "o/r", ticket: 1 };

function setup(options: { deferFirstWrite: boolean; hourlyBudget?: number; limited?: () => Error | undefined }) {
  const clock = new FakeClock(new Date(T0));
  const ledger = new FakeLedger();
  const sent: { step: string; at: number }[] = [];
  const slept: number[] = [];
  const log: PacerLogEntry[] = [];
  const send = (step: string) => async () => {
    const err = options.limited?.();
    if (err) throw err;
    sent.push({ step, at: clock.now().getTime() - T0 });
  };
  const inner = {
    commentOnTicket: send("commentOnTicket"),
    labelTicket: send("labelTicket"),
    readTicket: async () => {
      const err = options.limited?.();
      if (err) throw err;
      sent.push({ step: "readTicket", at: clock.now().getTime() - T0 });
      return { title: "t", body: "b" };
    },
  } as unknown as GitHubPort;
  const github = pacedGitHub(inner, {
    ledger,
    clock,
    deferFirstWrite: options.deferFirstWrite,
    ...(options.hourlyBudget === undefined ? {} : { hourlyBudget: options.hourlyBudget }),
    sleep: async (ms) => {
      slept.push(ms);
      clock.advance(ms);
    },
    log: (e) => log.push(e),
  });
  return { clock, ledger, github, sent, slept, log };
}

const limitedUntil = (ms: number) => new GitHubRateLimitedError(403, "POST", "/repos/o/r/issues/1/comments", "secondary rate limit", new Date(T0 + ms));

describe("the paced writer", () => {
  it("knows the write steps from their permissions", () => {
    expect([...WRITE_STEPS].sort()).toEqual(
      ["commentOnTicket", "fastForwardBranch", "labelPullRequest", "labelTicket", "markPullRequestReady", "mergeBaseIntoBranch", "openPullRequest", "postCheckRun", "postPullRequestReview", "pushBundle"].sort(),
    );
  });

  it("lets reads through without a reservation", async () => {
    const f = setup({ deferFirstWrite: true });
    await f.github.readTicket(TICKET);
    expect(await f.ledger.writeBudget()).toBeUndefined();
  });

  it("sends writes one spacing apart, across every writer sharing the Ledger", async () => {
    const f = setup({ deferFirstWrite: false });
    const other = pacedGitHub({ labelTicket: async () => {} } as unknown as GitHubPort, { ledger: f.ledger, clock: f.clock, deferFirstWrite: false, sleep: async () => {} });
    await other.labelTicket({ ...TICKET, label: "x" }); // another Lambda takes the first slot
    await f.github.commentOnTicket({ ...TICKET, body: "a" });
    await f.github.labelTicket({ ...TICKET, label: "b" });

    expect(f.sent).toEqual([
      { step: "commentOnTicket", at: 1_000 },
      { step: "labelTicket", at: 2_000 },
    ]);
    expect(f.log).toEqual([
      { event: "write-paced", step: "commentOnTicket", waitMs: 1_000 },
      { event: "write-paced", step: "labelTicket", waitMs: 1_000 },
    ]);
    expect(writesInLastHour(await f.ledger.writeBudget(), f.clock.now())).toBe(3);
  });

  it("defers a runFinished's first write rather than wait over 20 s, sending and counting nothing", async () => {
    const f = setup({ deferFirstWrite: true });
    await f.ledger.pushBackWrites(new Date(T0 + 21_000));

    await expect(f.github.commentOnTicket({ ...TICKET, body: "a" })).rejects.toMatchObject({ name: "GitHubWriteDeferred", reason: "backlog" });
    expect(f.sent).toEqual([]);
    expect(writesInLastHour(await f.ledger.writeBudget(), f.clock.now())).toBe(0);
    expect(f.log).toEqual([{ event: "write-deferred", step: "commentOnTicket", reason: "backlog", retryAt: new Date(T0 + 1_000).toISOString() }]);
  });

  it("never defers a write once one has gone out: the rest of the invocation waits its turn", async () => {
    const f = setup({ deferFirstWrite: true });
    await f.github.commentOnTicket({ ...TICKET, body: "a" });
    await f.ledger.pushBackWrites(new Date(T0 + 60_000));
    await f.github.labelTicket({ ...TICKET, label: "b" });

    expect(f.sent.map((s) => s.at)).toEqual([0, 60_000]);
  });

  it("waits rather than defers in a poll, sweep or runFailed, up to 2 minutes", async () => {
    const f = setup({ deferFirstWrite: false });
    await f.ledger.pushBackWrites(new Date(T0 + 90_000));
    await f.github.commentOnTicket({ ...TICKET, body: "a" });
    expect(f.sent).toEqual([{ step: "commentOnTicket", at: 90_000 }]);

    await f.ledger.pushBackWrites(new Date(f.clock.now().getTime() + 121_000));
    await expect(f.github.labelTicket({ ...TICKET, label: "b" })).rejects.toBeInstanceOf(GitHubWriteDeferred);
  });

  it("holds a deferrable write to the hourly budget, and lets the writes that can't wait go over it", async () => {
    const f = setup({ deferFirstWrite: true, hourlyBudget: 2 });
    for (let i = 0; i < 2; i++) await f.ledger.reserveWrite(f.clock.now(), { spacingMs: 0, maxWaitMs: 0 });

    await expect(f.github.commentOnTicket({ ...TICKET, body: "a" })).rejects.toMatchObject({ reason: "hourly-budget" });
    expect(f.sent).toEqual([]);
    const committed = pacedGitHub({ labelTicket: async () => {} } as unknown as GitHubPort, { ledger: f.ledger, clock: f.clock, deferFirstWrite: false, hourlyBudget: 2, sleep: async () => {} });
    await committed.labelTicket({ ...TICKET, label: "x" });
    expect(writesInLastHour(await f.ledger.writeBudget(), f.clock.now())).toBe(3);
  });

  it("pushes every writer back when GitHub rate-limits a write, and defers a deferrable one", async () => {
    const f = setup({ deferFirstWrite: true, limited: () => limitedUntil(60_000) });

    await expect(f.github.commentOnTicket({ ...TICKET, body: "a" })).rejects.toMatchObject({ name: "GitHubWriteDeferred", reason: "rate-limited" });
    expect((await f.ledger.writeBudget())!.nextSendAt).toEqual(new Date(T0 + 60_000));
    expect(f.log.map((e) => e.event)).toEqual(["write-pushback", "write-deferred"]);
  });

  it("sends a write that can't be deferred again once GitHub's pushback is over", async () => {
    let calls = 0;
    const f = setup({ deferFirstWrite: false, limited: () => (calls++ === 0 ? limitedUntil(60_000) : undefined) });
    await f.github.commentOnTicket({ ...TICKET, body: "a" });

    expect(f.sent).toEqual([{ step: "commentOnTicket", at: 60_000 }]);
    expect(f.log.map((e) => e.event)).toEqual(["write-pushback", "write-paced"]);
  });

  it("gives up after two resends, with GitHub's error", async () => {
    const f = setup({ deferFirstWrite: false, limited: () => limitedUntil(f.clock.now().getTime() - T0 + 10_000) });
    await expect(f.github.commentOnTicket({ ...TICKET, body: "a" })).rejects.toBeInstanceOf(GitHubRateLimitedError);
    expect(f.log.filter((e) => e.event === "write-pushback")).toHaveLength(3);
  });

  it("pushes writers back when GitHub rate-limits a read, and still fails the read", async () => {
    const f = setup({ deferFirstWrite: true, limited: () => limitedUntil(30_000) });
    await expect(f.github.readTicket(TICKET)).rejects.toBeInstanceOf(GitHubRateLimitedError);
    expect((await f.ledger.writeBudget())!.nextSendAt).toEqual(new Date(T0 + 30_000));
  });
});
