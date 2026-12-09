// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Simulates the paced writer and admission against the hourly write budget (#27, ADR-0011) at load test a3's load and
// at cap 20, with and without them, and writes docs/research/write-budget-results.md.
//
//   npx tsx scripts/sim/write-budget-sweep.ts [--out docs/research/write-budget-results.md] [--seeds 3]
import { writeFile } from "node:fs/promises";
import { args } from "../load/github.js";
import { peakPerMinute } from "../load/report-lib.js";
import { simulate, type SimConfig, type SimResult } from "./sim.js";
import { summarize } from "./sweep.js";

/**
 * Load test a3's Runs, stub agent (`load-test-a3.md`): slot to outcome, with the Runner's start folded in. Runs that
 * short land their writes close together, which is what took a3 to 78 writes a minute.
 */
const A3_DURATIONS: SimConfig["durations"] = {
  implement: { p50Sec: 14, p90Sec: 16 },
  verify: { p50Sec: 21, p90Sec: 25 },
  review: { p50Sec: 8, p90Sec: 11 },
  rework: { p50Sec: 14, p90Sec: 16 },
  explore: { p50Sec: 14, p90Sec: 16 },
};

/** a3: 100 Tickets filed 3 s apart on one repo. */
const A3: SimConfig = { tickets: 100, cap: 10, durations: A3_DURATIONS, runnerStartSec: 0, burstIntervalSec: 3, maxRunsPerTicket: 1000 };

const SCENARIOS: readonly { label: string; config: SimConfig }[] = [
  { label: "a3: 100-Ticket burst, stub agent, cap 10, 1 repo", config: A3 },
  { label: "the same burst at cap 20", config: { ...A3, cap: 20 } },
  { label: "100-Ticket burst, real-agent Run times, cap 20, 3 repos", config: { tickets: 100, cap: 20, repos: 3, burstIntervalSec: 3, maxRunsPerTicket: 1000 } },
  { label: "steady 60 Tickets an hour for 3 h, real-agent Run times, cap 20, 3 repos", config: { tickets: 180, cap: 20, repos: 3, arrivalPerHour: 60, maxRunsPerTicket: 1000 } },
];

const HORIZONS_MIN = [0, 5, 10, 20];

/** Without the pacer; with it at 1 write/s and no hourly budget to speak of (the per-minute limit alone); and as deployed. */
const VARIANTS: readonly { label: string; writeBudget?: NonNullable<SimConfig["writeBudget"]> }[] = [
  { label: "none" },
  { label: "1 write/s only", writeBudget: { hourlyBudget: 3_600 } },
  { label: "1 write/s, 450/h", writeBudget: {} },
];

/** GitHub's limits per App: 80 content-creating requests a minute, 500 an hour. */
const GITHUB_PER_MINUTE = 80;
const GITHUB_PER_HOUR = 500;

interface Row {
  readonly merged: number;
  readonly filed: number;
  readonly makespanMin: number;
  readonly p50Min: number;
  readonly p90Min: number;
  readonly writes: number;
  readonly peakPerMinute: number;
  /** The most writes in any 60 seconds, and in any 60 minutes, sliding. */
  readonly peakSliding60s: number;
  readonly peakSlidingHour: number;
  readonly paced: number;
  readonly meanWaitSec: number;
  readonly maxWaitSec: number;
  readonly deferred: number;
  readonly newWorkWaitP90Min: number;
}

/** The most `times` (sorted) inside any window of `windowMs`. */
function peakSliding(times: readonly number[], windowMs: number): number {
  let peak = 0;
  for (let lo = 0, hi = 0; hi < times.length; hi++) {
    while (times[hi]! - times[lo]! >= windowMs) lo++;
    peak = Math.max(peak, hi - lo + 1);
  }
  return peak;
}

function row(r: SimResult): Row {
  const s = summarize(r);
  const writes = r.report.calls.filter((c) => c.write).map((c) => c.at.getTime()).sort((a, b) => a - b);
  const newWorkWaits = r.report.outcomes.filter((o) => o.task === "implement" || o.task === "explore").map((o) => o.queueWaitMs ?? 0).sort((a, b) => a - b);
  const p90 = newWorkWaits[Math.max(0, Math.ceil(0.9 * newWorkWaits.length) - 1)] ?? 0;
  const pacer = r.pacer;
  return {
    merged: s.merged,
    filed: r.report.tickets.length,
    makespanMin: s.makespanMin,
    p50Min: s.filedToMergedP50Min,
    p90Min: s.filedToMergedP90Min,
    writes: writes.length,
    peakPerMinute: peakPerMinute(writes.map((t) => new Date(t))),
    peakSliding60s: peakSliding(writes, 60_000),
    peakSlidingHour: peakSliding(writes, 3_600_000),
    paced: pacer?.paced ?? 0,
    meanWaitSec: pacer && pacer.paced ? pacer.waitMsTotal / pacer.paced / 1000 : 0,
    maxWaitSec: (pacer?.waitMsMax ?? 0) / 1000,
    deferred: pacer ? Object.values(pacer.deferred).reduce((a, b) => a + b, 0) : 0,
    newWorkWaitP90Min: p90 / 60_000,
  };
}

async function averaged(config: SimConfig, seeds: number): Promise<Row> {
  const rows: Row[] = [];
  for (let seed = 1; seed <= seeds; seed++) rows.push(row(await simulate({ ...config, seed })));
  const keys = Object.keys(rows[0]!) as (keyof Row)[];
  // Peaks are the worst seed's; everything else is the mean.
  const worst: (keyof Row)[] = ["peakPerMinute", "peakSliding60s", "peakSlidingHour", "maxWaitSec"];
  return Object.fromEntries(keys.map((k) => [k, worst.includes(k) ? Math.max(...rows.map((r) => r[k])) : rows.reduce((a, r) => a + r[k], 0) / rows.length])) as unknown as Row;
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n >= 100 ? n.toFixed(0) : n.toFixed(1);
}

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const out = opts.get("out") ?? "docs/research/write-budget-results.md";
  const seeds = Number(opts.get("seeds") ?? "3");
  const lines = [
    "# Write budget results (#27)",
    "",
    `Generated by \`npx tsx scripts/sim/write-budget-sweep.ts\` (${seeds} seeds per row: means, except peaks and the longest wait, which are the worst seed's). The real factory core on the fakes, as in \`sim.ts\`, with and without the paced writer and admission (ADR-0011): writes 1 s apart through one Ledger item, a deferrable first write per runFinished, the Run workflow's jittered retry, and new Tickets admitted against the hourly budget. Each load runs three ways: without the pacer; paced 1 s apart with an hourly budget of 3,600, which never binds, so only the per-minute pacing shows; and as deployed, 1 s apart with a budget of 450. Every simulated core invocation builds its own paced port, as each Lambda does, and invocations sleeping on a send time interleave on the simulated clock. Writes include the git push. No Run fails Verify or review, and there is no Run cap, so every Ticket merges and throughput shows.`,
    "",
    `GitHub's limits per App: ${GITHUB_PER_MINUTE} content-creating requests a minute and ${GITHUB_PER_HOUR} an hour. Which window GitHub counts in isn't documented, so peaks are given per wall-clock minute (as the load report counts them), and in any 60 seconds and any 60 minutes, sliding.`,
    "",
    "| Load | Pacing | Merged | First filed to last merge (min) | Filed to merged p50 / p90 (min) | Writes | Peak / wall-clock min | Peak / any 60 s | Peak / any 60 min | Writes paced | Mean / max wait (s) | Deferred | New-work queue wait p90 (min) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const { label, config } of SCENARIOS) {
    for (const variant of VARIANTS) {
      const r = await averaged(variant.writeBudget ? { ...config, writeBudget: variant.writeBudget } : config, seeds);
      lines.push(
        `| ${label} | ${variant.label} | ${fmt(r.merged)} of ${r.filed} | ${fmt(r.makespanMin)} | ${fmt(r.p50Min)} / ${fmt(r.p90Min)} | ${fmt(r.writes)} | ${fmt(r.peakPerMinute)} | ${fmt(r.peakSliding60s)} | ${fmt(r.peakSlidingHour)} | ${fmt(r.paced)} | ${fmt(r.meanWaitSec)} / ${fmt(r.maxWaitSec)} | ${fmt(r.deferred)} | ${fmt(r.newWorkWaitP90Min)} |`,
      );
      console.error(`${label}, ${variant.label}: done`);
    }
  }
  lines.push(
    "",
    "## How far ahead admission looks",
    "",
    "Admission counts the hour's writes as they will stand this far ahead, since writes older than an hour by then no longer count (ADR-0011). Looking further ahead admits more, sooner, but the writes the admitted Tickets make come before the old ones have slid out, and the first writes of finished Runs are then deferred.",
    "",
    "| Load | Horizon (min) | First filed to last merge (min) | Filed to merged p50 / p90 (min) | Peak / any 60 min | Deferred | New-work queue wait p90 (min) |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const { label, config } of [SCENARIOS[0]!, SCENARIOS[3]!]) {
    for (const minutes of HORIZONS_MIN) {
      const r = await averaged({ ...config, writeBudget: { admissionHorizonMs: minutes * 60_000 } }, seeds);
      lines.push(`| ${label} | ${minutes} | ${fmt(r.makespanMin)} | ${fmt(r.p50Min)} / ${fmt(r.p90Min)} | ${fmt(r.peakSlidingHour)} | ${fmt(r.deferred)} | ${fmt(r.newWorkWaitP90Min)} |`);
      console.error(`${label}, horizon ${minutes}: done`);
    }
  }
  lines.push("");
  await writeFile(out, lines.join("\n"));
  console.log(lines.join("\n"));
}

await main();
