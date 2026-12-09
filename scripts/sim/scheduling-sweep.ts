// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Compares the orders in which freed slots go to queued Runs (#22), in the simulation of the real core, and writes
// docs/research/scheduling-results.md.
//
//   npx tsx scripts/sim/scheduling-sweep.ts [--out docs/research/scheduling-results.md] [--seeds 5]
import { writeFile } from "node:fs/promises";
import type { QueueOrder } from "../../src/core/index.js";
import { args } from "../load/github.js";
import { percentile } from "../load/report-lib.js";
import { simulate, type SimConfig, type SimResult } from "./sim.js";
import { summarize } from "./sweep.js";

const ORDERS: readonly { order: QueueOrder; label: string }[] = [
  { order: "fifo", label: "fifo" },
  { order: "stage", label: "stage (default)" },
];

/** The kinds of Run whose queue wait is reported: the merge lane's Verify apart from a Ticket's own. */
const KINDS = ["implement", "verify", "review", "rework", "lane"] as const;
type Kind = (typeof KINDS)[number];

interface Row {
  readonly merged: number;
  readonly escalated: number;
  readonly unfinished: number;
  readonly makespanMin: number;
  /** First filed to first merge, in minutes: how long the merge lane sat idle at the start. */
  readonly firstMergeMin: number;
  readonly p50Min: number;
  readonly p90Min: number;
  readonly runsPerMerged: number;
  /** Queue wait p90 per kind of Run, in minutes. */
  readonly waitP90Min: Readonly<Record<Kind, number>>;
  /** The longest any implement waited for a slot, in minutes: the cost of putting new work last. */
  readonly implementWaitMaxMin: number;
}

function row(r: SimResult): Row {
  const s = summarize(r);
  const waits = (kind: Kind) =>
    r.report.outcomes
      .filter((o) => o.queueWaitMs !== undefined && (kind === "lane" ? r.laneRunIds.has(o.runId) : o.task === kind && !r.laneRunIds.has(o.runId)))
      .map((o) => o.queueWaitMs! / 60_000);
  return {
    merged: s.merged,
    escalated: s.escalated,
    unfinished: s.unfinished,
    makespanMin: s.makespanMin,
    firstMergeMin: firstMerge(r),
    p50Min: s.filedToMergedP50Min,
    p90Min: s.filedToMergedP90Min,
    runsPerMerged: s.runsPerMerged,
    waitP90Min: Object.fromEntries(KINDS.map((k) => [k, percentile(waits(k), 90) ?? 0])) as Record<Kind, number>,
    implementWaitMaxMin: Math.max(0, ...waits("implement")),
  };
}

function firstMerge(r: SimResult): number {
  const { tickets } = r.report;
  const merged = tickets.filter((t) => t.mergedAt).map((t) => t.mergedAt!.getTime());
  if (merged.length === 0) return 0;
  return (Math.min(...merged) - Math.min(...tickets.map((t) => t.createdAt.getTime()))) / 60_000;
}

async function averaged(config: SimConfig, seeds: number): Promise<Row> {
  const rows: Row[] = [];
  for (let seed = 1; seed <= seeds; seed++) rows.push(row(await simulate({ ...config, seed })));
  const mean = (f: (r: Row) => number) => rows.reduce((a, r) => a + f(r), 0) / rows.length;
  return {
    merged: mean((r) => r.merged),
    escalated: mean((r) => r.escalated),
    unfinished: mean((r) => r.unfinished),
    makespanMin: mean((r) => r.makespanMin),
    firstMergeMin: mean((r) => r.firstMergeMin),
    p50Min: mean((r) => r.p50Min),
    p90Min: mean((r) => r.p90Min),
    runsPerMerged: mean((r) => r.runsPerMerged),
    waitP90Min: Object.fromEntries(KINDS.map((k) => [k, mean((r) => r.waitP90Min[k])])) as Record<Kind, number>,
    implementWaitMaxMin: mean((r) => r.implementWaitMaxMin),
  };
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n >= 100 ? n.toFixed(0) : n.toFixed(1);
}

/** A change against fifo, as a signed percentage. */
function delta(n: number, base: number): string {
  if (base === 0) return "";
  const pct = Math.round(((n - base) / base) * 100);
  return pct === 0 ? " (0%)" : ` (${pct > 0 ? "+" : ""}${pct}%)`;
}

const HEADER = [
  "| Order | Merged | Escalated | First merge (min) | First filed to last merge (min) | Filed to merged p50 (min) | p90 (min) | Runs / merged | Queue wait p90 (min): implement | Verify | review | rework | lane Verify | Longest implement wait (min) |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
];

function table(rows: readonly { label: string; r: Row }[]): string[] {
  const base = rows[0]!.r;
  return [
    ...HEADER,
    ...rows.map(({ label, r }) =>
      [
        label,
        fmt(r.merged) + (r.unfinished ? ` (+${fmt(r.unfinished)} unfinished)` : ""),
        fmt(r.escalated),
        fmt(r.firstMergeMin),
        fmt(r.makespanMin) + delta(r.makespanMin, base.makespanMin),
        fmt(r.p50Min) + delta(r.p50Min, base.p50Min),
        fmt(r.p90Min) + delta(r.p90Min, base.p90Min),
        fmt(r.runsPerMerged),
        ...KINDS.map((k) => fmt(r.waitP90Min[k])),
        fmt(r.implementWaitMaxMin),
      ].join(" | "),
    ).map((l) => `| ${l} |`),
  ];
}

/** Verify fails 20% of the time and review asks for changes 30% of the time, as in `sim-results.md` §6. */
const AGENT_LIKE = { verifyFailRate: 0.2, reviewChangesRate: 0.3 } as const;
const UNCAPPED = 1000;

interface Scenario {
  readonly label: string;
  readonly config: SimConfig;
}

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const out = opts.get("out") ?? "docs/research/scheduling-results.md";
  const seeds = Number(opts.get("seeds") ?? "5");
  const lines = [
    "# Scheduling results (#22)",
    "",
    `Generated by \`npx tsx scripts/sim/scheduling-sweep.ts\` (${seeds} seeds per row, averaged). The real factory core runs on the in-memory fakes with a simulated clock, as in \`sim-results.md\`, with the merge lane of ADR-0008. The core's \`queueOrder\` option decides which queued Run a freed slot goes to. Cap 10 throughout; every repo is Autonomous with the whole cap as its share.`,
    "",
    "Orders:",
    "",
    "- **fifo:** oldest queued Run first, whatever its Task. The factory's order before ADR-0009.",
    "- **stage (default):** the merge lane's Verify first (it holds its repo's turn), then review, then a Ticket's Verify, then rework, then explore and implement. Oldest queued first within a stage. The factory's default since ADR-0009.",
    "",
    "Two more orders were measured in commit 917fcf3 and dropped: *age* (oldest Ticket first) and *stage, then age*. Both came within a few percent of stage in every scenario, and Ticket age isn't in a Run's record, so they would cost a Ledger change for no gain (ADR-0009).",
    "",
    "Columns: *first merge* is first filed to first merge, which shows how long a repo's merge lane sat idle at the start. Queue wait is claim to slot, per kind of Run; *lane Verify* is the merge lane's Verify, and *Verify* a Ticket's own. Percentage changes are against fifo. Filed-to-merged percentiles are over merged Tickets only.",
    "",
    "Failure profiles:",
    "",
    "- **clean:** nothing fails Verify and review always passes, so each Ticket is implement, Verify, review, then at most one lane Verify. No Run cap per Ticket.",
    "- **agent-like:** Verify fails 20% of the time (the lane's too) and review asks for changes 30% of the time, each costing a rework round (`sim-results.md` §6). No Run cap per Ticket, so throughput shows; §4 repeats it with the deployed cap of 10 Runs.",
    "",
  ];

  const body: string[] = [];
  const summary: string[] = [
    "## Summary: fifo against stage",
    "",
    "Filed to merged p50 and p90, and first filed to last merge, in minutes, for every scenario below. The change is stage's against fifo.",
    "",
    "| Scenario | p50 fifo | p50 stage | p90 fifo | p90 stage | Makespan fifo | Makespan stage | Implement wait p90 fifo | Implement wait p90 stage |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const section = async (title: string, note: string, scenarios: readonly Scenario[]) => {
    console.error(title);
    body.push(`## ${title}`, "", note, "");
    for (const { label, config } of scenarios) {
      body.push(`### ${label}`, "");
      const rows = [];
      for (const { order, label: name } of ORDERS) rows.push({ label: name, r: await averaged({ ...config, queueOrder: order }, seeds) });
      body.push(...table(rows), "");
      const [f, st] = [rows[0]!.r, rows[1]!.r];
      summary.push(
        `| ${title.replace(/^\d+\. /, "")}: ${label} | ${fmt(f.p50Min)} | ${fmt(st.p50Min)}${delta(st.p50Min, f.p50Min)} | ${fmt(f.p90Min)} | ${fmt(st.p90Min)}${delta(st.p90Min, f.p90Min)} | ${fmt(f.makespanMin)} | ${fmt(st.makespanMin)}${delta(st.makespanMin, f.makespanMin)} | ${fmt(f.waitP90Min.implement)} | ${fmt(st.waitP90Min.implement)} |`,
      );
    }
  };

  const both = (label: string, config: SimConfig): Scenario[] => [
    { label: `${label}, clean`, config: { ...config, maxRunsPerTicket: UNCAPPED } },
    { label: `${label}, agent-like`, config: { ...config, ...AGENT_LIKE, maxRunsPerTicket: UNCAPPED } },
  ];

  await section(
    "1. Bursts on one repo",
    "Tickets filed 3 s apart, as the load driver does. One repo's lane merges about 20 PRs an hour, so a large burst on one repo is bound by the lane, not by slots.",
    [24, 50, 100].flatMap((n) => both(`${n} Tickets`, { tickets: n, cap: 10 })),
  );
  await section(
    "2. Steady arrivals on one repo",
    "60 Tickets at a steady rate.",
    [8, 20, 40].flatMap((perHour) => both(`${perHour} Tickets / h`, { tickets: 60, arrivalPerHour: perHour, cap: 10, maxHours: 72 })),
  );
  await section(
    "3. Three repos",
    "Tickets spread round robin over 3 repos, so there are three lanes and slots, not lanes, bind first.",
    [
      ...both("100 Tickets in a burst", { tickets: 100, repos: 3, cap: 10 }),
      ...both("120 Tickets at 40 / h", { tickets: 120, arrivalPerHour: 40, repos: 3, cap: 10, maxHours: 72 }),
      ...both("120 Tickets at 60 / h", { tickets: 120, arrivalPerHour: 60, repos: 3, cap: 10, maxHours: 72 }),
    ],
  );
  await section("4. As deployed: 10 Runs per Ticket", "Agent-like failure rates with the deployed Run cap, so some Tickets escalate. The order doesn't change how many Runs a Ticket needs, only when they run.", [
    { label: "100 Tickets in a burst, one repo", config: { tickets: 100, cap: 10, ...AGENT_LIKE } },
    { label: "100 Tickets in a burst, 3 repos", config: { tickets: 100, repos: 3, cap: 10, ...AGENT_LIKE } },
  ]);

  lines.push(...summary, "", ...body);
  await writeFile(out, `${lines.join("\n")}\n`);
  console.error(`Wrote ${out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
