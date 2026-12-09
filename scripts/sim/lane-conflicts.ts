// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Simulates Tickets whose PRs conflict with each other in the merge lane (#30): groups of Tickets that all edit one
// file, as phase B's four Tickets that edit `app/lib/utils.ts` do. Prints one Markdown table, for
// docs/research/lane-conflict-results.md.
//
//   npx tsx scripts/sim/lane-conflicts.ts [--seeds 5] [--max-runs 10]
import { args } from "../load/github.js";
import { simulate, type SimConfig } from "./sim.js";
import { summarize } from "./sweep.js";

interface Row {
  readonly merged: number;
  readonly escalated: number;
  readonly unfinished: number;
  readonly makespanMin: number;
  readonly filedToMergedP90Min: number;
  readonly runsPerMerged: number;
  /** Runs per Ticket in a conflict group, mean and the most any one took. */
  readonly groupRunsMean: number;
  readonly groupRunsMax: number;
  /** Rework Runs per conflict group Ticket. */
  readonly groupReworks: number;
}

/** Spread `size` Tickets of `n` evenly, starting at `offset`, so a group's PRs reach the lane at different times. */
function spread(n: number, size: number, offset: number): number[] {
  return Array.from({ length: size }, (_, i) => 1 + ((offset + Math.floor((i * n) / size)) % n));
}

export const SCENARIOS: readonly { readonly label: string; readonly config: Omit<SimConfig, "seed"> }[] = [
  { label: "24 in a burst, no conflicts", config: { tickets: 24, cap: 10 } },
  { label: "24 in a burst, 4 edit one file (b2)", config: { tickets: 24, cap: 10, conflictGroups: [spread(24, 4, 4)] } },
  { label: "24 in a burst, 6 edit one file", config: { tickets: 24, cap: 10, conflictGroups: [spread(24, 6, 2)] } },
  { label: "24 in a burst, 3 groups of 4", config: { tickets: 24, cap: 10, conflictGroups: [spread(24, 4, 0), spread(24, 4, 2), spread(24, 4, 4)] } },
  { label: "50 in a burst, 2 groups of 5", config: { tickets: 50, cap: 10, conflictGroups: [spread(50, 5, 1), spread(50, 5, 6)] } },
  { label: "40 at 20 / h, 8 edit one file", config: { tickets: 40, cap: 10, arrivalPerHour: 20, conflictGroups: [spread(40, 8, 3)] } },
];

export async function runScenario(config: Omit<SimConfig, "seed">, seeds: number): Promise<Row> {
  const rows: Row[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const result = await simulate({ ...config, seed });
    const s = summarize(result);
    const group = new Set((config.conflictGroups ?? []).flat());
    const perTicket = [...group].map((t) => result.report.outcomes.filter((o) => o.ticket === t));
    rows.push({
      merged: s.merged,
      escalated: s.escalated,
      unfinished: s.unfinished,
      makespanMin: s.makespanMin,
      filedToMergedP90Min: s.filedToMergedP90Min,
      runsPerMerged: s.runsPerMerged,
      groupRunsMean: perTicket.length ? perTicket.reduce((a, rs) => a + rs.length, 0) / perTicket.length : 0,
      groupRunsMax: Math.max(0, ...perTicket.map((rs) => rs.length)),
      groupReworks: perTicket.length ? perTicket.reduce((a, rs) => a + rs.filter((o) => o.task === "rework").length, 0) / perTicket.length : 0,
    });
  }
  const keys = Object.keys(rows[0]!) as (keyof Row)[];
  return Object.fromEntries(keys.map((k) => [k, rows.reduce((a, r) => a + r[k], 0) / rows.length])) as unknown as Row;
}

const COLUMNS: readonly [keyof Row, string][] = [
  ["merged", "Merged"],
  ["escalated", "Escalated"],
  ["unfinished", "Unfinished"],
  ["makespanMin", "First filed to last merge (min)"],
  ["filedToMergedP90Min", "Filed to merged p90 (min)"],
  ["runsPerMerged", "Runs / merged"],
  ["groupRunsMean", "Runs per conflicting Ticket (mean)"],
  ["groupRunsMax", "(max)"],
  ["groupReworks", "Reworks per conflicting Ticket"],
];

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const seeds = Number(opts.get("seeds") ?? "5");
  const maxRuns = opts.get("max-runs"); // the Run cap per Ticket; default the core's (10)
  const lines = [`| Scenario | ${COLUMNS.map(([, name]) => name).join(" | ")} |`, `| --- | ${COLUMNS.map(() => "---").join(" | ")} |`];
  for (const { label, config } of SCENARIOS) {
    const row = await runScenario({ ...config, ...(maxRuns ? { maxRunsPerTicket: Number(maxRuns) } : {}) }, seeds);
    lines.push(`| ${label} | ${COLUMNS.map(([k]) => fmt(row[k])).join(" | ")} |`);
  }
  console.log(lines.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
