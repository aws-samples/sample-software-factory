// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { loadReport, peakOverlap } from "../../scripts/load/report-lib.js";
import { simulate } from "../../scripts/sim/sim.js";
import { summarize } from "../../scripts/sim/sweep.js";

describe("the factory simulation (#19)", () => {
  it("takes one Ticket through implement, Verify and review to a merge", async () => {
    const r = await simulate({ tickets: 1, cap: 10 });
    expect(r.report.outcomes.map((o) => `${o.task}:${o.outcome}`)).toEqual(["implement:pr-opened", "verify:verify-passed", "review:merged"]);
    expect(r.report.tickets[0]!.mergedAt).toBeDefined();
    expect(r.unfinished).toBe(0);
  });

  it("is repeatable for a seed", async () => {
    const a = summarize(await simulate({ tickets: 10, cap: 5, seed: 7 }));
    const b = summarize(await simulate({ tickets: 10, cap: 5, seed: 7 }));
    expect(a).toEqual(b);
  });

  it("merges a burst through the merge lane, with no rework or second review, and never runs more than the cap", async () => {
    const r = await simulate({ tickets: 8, cap: 3, maxRunsPerTicket: 1000 });
    const s = summarize(r);
    expect(s.merged).toBe(8);
    expect(r.report.outcomes.some((o) => o.outcome === "merge-queued")).toBe(true);
    expect(r.report.outcomes.filter((o) => o.task === "review")).toHaveLength(8);
    expect(r.report.outcomes.some((o) => o.task === "rework")).toBe(false);
    const holding = r.report.outcomes.filter((o) => o.slotAcquiredAt).map((o) => ({ from: Date.parse(o.slotAcquiredAt!), to: Date.parse(o.finishedAt) }));
    expect(peakOverlap(holding)).toBeLessThanOrEqual(3);
  });

  it("counts token requests as live does: a mint per step per repo, a lookup per repo per invocation, neither a write (#25)", async () => {
    const r = await simulate({ tickets: 2, cap: 10, repos: 2 });
    const calls = r.report.calls;
    const mints = calls.filter((c) => c.step === "mintToken");
    const lookups = calls.filter((c) => c.step === "findInstallation");
    const stepCalls = calls.filter((c) => c.step !== "mintToken" && c.step !== "findInstallation");

    expect(mints.length).toBeGreaterThan(0);
    expect([...mints, ...lookups].every((c) => !c.write)).toBe(true);
    // listActivity mints once per repo per poll, and reads three pages for each repo.
    const listing = stepCalls.filter((c) => c.step === "listActivity").length;
    expect(mints.filter((c) => c.forStep === "listActivity").length * 3).toBe(listing);
    // A single poll at the first poll instant touches both repos: two lookups, two mints.
    const firstPoll = calls[0]!.at.getTime();
    expect(lookups.filter((c) => c.at.getTime() === firstPoll).map((c) => c.forStep)).toEqual(["listActivity", "listActivity"]);
    // Every mint precedes a step, and lookups never outnumber mints.
    expect(lookups.length).toBeLessThanOrEqual(mints.length);

    const report = loadReport(r.report);
    expect(report).toContain(`| mintToken | ${mints.length} | 0 | 0 |`);
    expect(report).toContain(`| findInstallation | ${lookups.length} | 0 | 0 |`);
  });

  it("makes Tickets in a conflict group conflict in the lane, and merges them all, each after one rework at most (#30)", async () => {
    const group = [2, 4, 6, 8];
    const r = await simulate({ tickets: 8, cap: 10, conflictGroups: [group] });
    expect(summarize(r).merged).toBe(8);
    const reworks = r.report.outcomes.filter((o) => o.task === "rework");
    expect(reworks.length).toBeGreaterThan(0);
    expect(reworks.every((o) => group.includes(o.ticket))).toBe(true);
    for (const t of group) expect(reworks.filter((o) => o.ticket === t).length).toBeLessThanOrEqual(1);
    expect(r.report.calls.some((c) => c.step === "mergeBaseIntoBranch")).toBe(true);
  });

  it("paces writes 1 s apart and holds the hour to its budget, still merging every Ticket (#27)", async () => {
    const fast = { implement: { p50Sec: 14, p90Sec: 16 }, verify: { p50Sec: 21, p90Sec: 25 }, review: { p50Sec: 8, p90Sec: 11 }, rework: { p50Sec: 14, p90Sec: 16 }, explore: { p50Sec: 14, p90Sec: 16 } };
    const config = { tickets: 30, cap: 10, durations: fast, runnerStartSec: 0 };
    const unpaced = await simulate(config);
    const paced = await simulate({ ...config, writeBudget: { hourlyBudget: 150 } });
    const writes = (r: typeof paced) => r.report.calls.filter((c) => c.write).map((c) => c.at.getTime()).sort((a, b) => a - b);
    const peak = (times: number[], windowMs: number) => Math.max(...times.map((t, i) => times.slice(i).filter((u) => u - t < windowMs).length));

    expect(peak(writes(unpaced), 60_000)).toBeGreaterThan(60);
    expect(summarize(paced).merged).toBe(30);
    expect(peak(writes(paced), 60_000)).toBeLessThanOrEqual(60);
    expect(peak(writes(paced), 3_600_000)).toBeLessThanOrEqual(150);
    expect(paced.pacer!.paced).toBeGreaterThan(0);
    // Admission held new Tickets back, so Tickets took longer than unpaced.
    expect(summarize(paced).makespanMin).toBeGreaterThan(summarize(unpaced).makespanMin);
  });
});
