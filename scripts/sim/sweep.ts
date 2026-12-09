// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Runs the simulation (#19) over sweeps of load, cap, repos and failure rates, and writes one Markdown table per
// sweep to docs/research/sim-results.md.
//
//   npx tsx scripts/sim/sweep.ts [--out docs/research/sim-results.md] [--seeds 3]
import { writeFile } from "node:fs/promises";
import { args } from "../load/github.js";
import { peakPerMinute, percentile } from "../load/report-lib.js";
import { simulate, type SimConfig, type SimResult } from "./sim.js";

/** The numbers each sweep reports per configuration, averaged over seeds. */
export interface Summary {
  readonly merged: number;
  readonly escalated: number;
  readonly unfinished: number;
  /** First Ticket filed to last merge, in minutes. */
  readonly makespanMin: number;
  readonly mergesPerHour: number;
  readonly filedToMergedP50Min: number;
  readonly filedToMergedP90Min: number;
  readonly queueWaitP90Sec: number;
  readonly runsPerMerged: number;
  /** Run-minutes spent after a base move, per merged Ticket: work merging main forced. */
  readonly churnMinPerMerged: number;
  readonly writesPerTicket: number;
  readonly peakWritesPerMin: number;
  readonly writesPerHour: number;
}

export function summarize(r: SimResult): Summary {
  const { tickets, outcomes, calls } = r.report;
  const merged = tickets.filter((t) => t.mergedAt);
  const byTicket = new Map<number, typeof outcomes>();
  for (const o of [...outcomes].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) byTicket.set(o.ticket, [...(byTicket.get(o.ticket) ?? []), o]);
  const firstFiled = Math.min(...tickets.map((t) => t.createdAt.getTime()));
  const lastMerged = merged.length ? Math.max(...merged.map((t) => t.mergedAt!.getTime())) : firstFiled;
  const makespanMs = lastMerged - firstFiled;
  const toMerge = merged.map((t) => t.mergedAt!.getTime() - t.createdAt.getTime());
  const churnMs = [...byTicket.values()].map((rs) => {
    const i = rs.findIndex((o) => o.outcome === "base-moved");
    return i < 0 ? 0 : rs.slice(i + 1).reduce((a, o) => a + o.durationMs, 0);
  });
  const writes = calls.filter((c) => c.write);
  const spanHours = Math.max(1 / 60, (Math.max(...calls.map((c) => c.at.getTime())) - firstFiled) / 3_600_000);
  return {
    merged: merged.length,
    escalated: tickets.filter((t) => !t.mergedAt && byTicket.get(t.number)?.some((o) => o.outcome === "escalated")).length,
    unfinished: r.unfinished,
    makespanMin: makespanMs / 60_000,
    mergesPerHour: merged.length > 1 ? (merged.length / makespanMs) * 3_600_000 : 0,
    filedToMergedP50Min: (percentile(toMerge, 50) ?? 0) / 60_000,
    filedToMergedP90Min: (percentile(toMerge, 90) ?? 0) / 60_000,
    queueWaitP90Sec: (percentile(outcomes.map((o) => o.queueWaitMs ?? 0), 90) ?? 0) / 1000,
    runsPerMerged: merged.length ? outcomes.length / merged.length : 0,
    churnMinPerMerged: merged.length ? churnMs.reduce((a, b) => a + b, 0) / 60_000 / merged.length : 0,
    writesPerTicket: writes.length / tickets.length,
    peakWritesPerMin: peakPerMinute(writes.map((c) => c.at)),
    writesPerHour: writes.length / spanHours,
  };
}

async function averaged(config: SimConfig, seeds: number): Promise<Summary> {
  const runs: Summary[] = [];
  for (let seed = 1; seed <= seeds; seed++) runs.push(summarize(await simulate({ ...config, seed })));
  const keys = Object.keys(runs[0]!) as (keyof Summary)[];
  return Object.fromEntries(keys.map((k) => [k, runs.reduce((a, r) => a + r[k], 0) / runs.length])) as unknown as Summary;
}

interface Sweep {
  readonly title: string;
  readonly note: string;
  readonly vary: string;
  readonly configs: readonly { readonly label: string; readonly config: SimConfig }[];
  readonly columns: readonly (keyof Summary)[];
}

const COLUMN_NAMES: Record<keyof Summary, string> = {
  merged: "Merged",
  escalated: "Escalated",
  unfinished: "Unfinished",
  makespanMin: "First filed to last merge (min)",
  mergesPerHour: "Merges / h",
  filedToMergedP50Min: "Filed to merged p50 (min)",
  filedToMergedP90Min: "p90 (min)",
  queueWaitP90Sec: "Queue wait p90 (s)",
  runsPerMerged: "Runs / merged",
  churnMinPerMerged: "Churn Run-min / merged",
  writesPerTicket: "GitHub writes / Ticket",
  peakWritesPerMin: "Peak writes / min",
  writesPerHour: "Writes / h",
};

const UNCAPPED = 1000; // Runs per Ticket: high enough that nothing escalates, to see raw throughput

const SWEEPS: Sweep[] = [
  {
    title: "1. A burst on one Autonomous repo, as deployed (cap 10, 10 Runs per Ticket)",
    note: "Tickets filed 3 s apart, as the load driver does. Every merge moves main, so every other ready PR goes back through rework, Verify and review.",
    vary: "Tickets",
    configs: [1, 5, 10, 20, 50].map((n) => ({ label: String(n), config: { tickets: n, cap: 10 } })),
    columns: ["merged", "escalated", "makespanMin", "mergesPerHour", "filedToMergedP90Min", "runsPerMerged", "churnMinPerMerged", "writesPerTicket"],
  },
  {
    title: "2. The same bursts with no Run cap per Ticket: the repo's raw merge throughput",
    note: "Nothing escalates, so this shows how fast one repo can merge with fast-forward-only merging, and what the churn costs.",
    vary: "Tickets",
    configs: [5, 10, 20, 50].map((n) => ({ label: String(n), config: { tickets: n, cap: 10, maxRunsPerTicket: UNCAPPED } })),
    columns: ["merged", "makespanMin", "mergesPerHour", "filedToMergedP50Min", "filedToMergedP90Min", "runsPerMerged", "churnMinPerMerged", "queueWaitP90Sec"],
  },
  {
    title: "3. Raising the concurrency cap doesn't help one repo",
    note: "20 Tickets in a burst, no Run cap per Ticket.",
    vary: "Cap",
    configs: [5, 10, 25, 100].map((cap) => ({ label: String(cap), config: { tickets: 20, cap, maxRunsPerTicket: UNCAPPED } })),
    columns: ["makespanMin", "mergesPerHour", "filedToMergedP90Min", "runsPerMerged", "churnMinPerMerged", "queueWaitP90Sec"],
  },
  {
    title: "4. Steady arrivals on one repo: where it stops keeping up",
    note: "60 Tickets at a steady rate, cap 10, as deployed (10 Runs per Ticket).",
    vary: "Tickets / h",
    configs: [2, 4, 6, 8, 12, 20].map((perHour) => ({ label: String(perHour), config: { tickets: 60, arrivalPerHour: perHour, cap: 10, maxHours: 72 } })),
    columns: ["merged", "escalated", "filedToMergedP50Min", "filedToMergedP90Min", "runsPerMerged", "churnMinPerMerged", "queueWaitP90Sec"],
  },
  {
    title: "5. Spreading the same burst over more repos",
    note: "100 Tickets in a burst, cap 25, as deployed (10 Runs per Ticket). Repos merge independently, so merge throughput scales with repos until the cap binds.",
    vary: "Repos",
    configs: [1, 2, 5, 10, 25].map((repos) => ({ label: String(repos), config: { tickets: 100, repos, cap: 25 } })),
    columns: ["merged", "escalated", "makespanMin", "mergesPerHour", "filedToMergedP90Min", "queueWaitP90Sec", "runsPerMerged", "peakWritesPerMin", "writesPerHour"],
  },
  {
    title: "6. Real-agent-like failure rates",
    note: "Verify fails 20% of the time and review asks for changes 30% of the time, each costing a rework round. 50 Tickets at 6 per hour on one repo, cap 10.",
    vary: "Runs per Ticket",
    configs: [10, 20, UNCAPPED].map((max) => ({ label: max === UNCAPPED ? "no cap" : String(max), config: { tickets: 50, arrivalPerHour: 6, cap: 10, maxRunsPerTicket: max, verifyFailRate: 0.2, reviewChangesRate: 0.3, maxHours: 72 } })),
    columns: ["merged", "escalated", "filedToMergedP50Min", "filedToMergedP90Min", "runsPerMerged", "churnMinPerMerged", "writesPerTicket"],
  },
  {
    title: "7. GitHub write load across many repos",
    note: "1,000 Tickets at a steady 240 per hour over 50 repos, cap 100. GitHub's documented content-creation limits are about 80 per minute and 500 per hour (their scope, per App or per installation, is open question 2).",
    vary: "Tickets / h",
    configs: [60, 120, 240].map((perHour) => ({ label: String(perHour), config: { tickets: 1000, arrivalPerHour: perHour, repos: 50, cap: 100, maxHours: 24 } })),
    columns: ["merged", "escalated", "writesPerTicket", "peakWritesPerMin", "writesPerHour", "queueWaitP90Sec"],
  },
];

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const out = opts.get("out") ?? "docs/research/sim-results.md";
  const seeds = Number(opts.get("seeds") ?? "3");
  const lines = [
    "# Simulation results",
    "",
    `Generated by \`npx tsx scripts/sim/sweep.ts\` (${seeds} seeds per row, averaged). The real factory core runs on the in-memory fakes with a simulated clock. Run durations are log-normal, calibrated from live Runs (\`docs/research/findings.md\`, Calibration); a Runner takes 5 s to start; the core polls every minute. GitHub requests are counted as the GitHub App adapter would make them. Merging \`main\` into a PR in rework never conflicts here, so real churn can only be worse.`,
    "",
  ];
  for (const sweep of SWEEPS) {
    console.error(sweep.title);
    lines.push(`## ${sweep.title}`, "", sweep.note, "", `| ${sweep.vary} | ${sweep.columns.map((c) => COLUMN_NAMES[c]).join(" | ")} |`, `| --- | ${sweep.columns.map(() => "---").join(" | ")} |`);
    for (const { label, config } of sweep.configs) {
      const s = await averaged(config, seeds);
      lines.push(`| ${label} | ${sweep.columns.map((c) => fmt(s[c])).join(" | ")} |`);
    }
    lines.push("");
  }
  await writeFile(out, `${lines.join("\n")}\n`);
  console.error(`Wrote ${out}`);
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n >= 100 ? n.toFixed(0) : n.toFixed(1);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
