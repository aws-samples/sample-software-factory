// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The load-test report (#19), as pure functions over what the factory recorded: the core Lambda's `run-outcome`,
// `run-failed-after-outcome`, `github-call` and `write-budget` log entries, the load run's Tickets as GitHub shows them, and a few CloudWatch metric sums. No AWS or
// GitHub calls happen here, so the numbers can be tested against fixed inputs.
import type { GitHubCall } from "../../src/adapters/github-app/github-calls.js";
import type { RunOutcomeLogEntry } from "../../src/adapters/run-outcome-log.js";
import type { FailedAfterOutcome } from "../../src/core/factory-core.js";

export interface TicketFacts {
  /** The Target repo the Ticket was filed in. Ticket numbers are per repo, so a Ticket is its repo and number. */
  readonly repo: string;
  readonly number: number;
  readonly createdAt: Date;
  /** When the factory's merge landed, as GitHub reports the PR's merge. */
  readonly mergedAt?: Date;
}

export interface CallEntry extends GitHubCall {
  readonly at: Date;
}

/** One CloudWatch metric, summed over the load run's window. */
export interface MetricSum {
  readonly label: string;
  readonly sum: number;
}

export interface LoadReportInput {
  readonly runId: string;
  /**
   * The Target repos the run filed Tickets in (#40). With more than one, the report adds a section per repo. GitHub
   * requests are totalled over every repo the factory works on, polls included, whichever are listed here.
   */
  readonly repos: readonly string[];
  /** A note on what was under test, e.g. "phase A: stub agent, cap 10". */
  readonly description?: string;
  /** The global concurrency cap the factory ran with, if known. */
  readonly cap?: number;
  readonly window: { readonly from: Date; readonly to: Date };
  readonly tickets: readonly TicketFacts[];
  readonly outcomes: readonly RunOutcomeLogEntry[];
  /** Runs whose workflow failed after their outcome was recorded, as runFailed or the sweep logged them (#34). */
  readonly failedAfterOutcome?: readonly FailedAfterOutcome[];
  readonly calls: readonly CallEntry[];
  readonly metrics?: readonly MetricSum[];
  /** The core's `write-budget` entries: its own count of the GitHub writes in the hour before each poll and sweep (ADR-0011). */
  readonly writeBudget?: readonly WriteBudgetSample[];
}

export interface WriteBudgetSample {
  readonly at: Date;
  readonly usedLastHour: number;
}

/** GitHub's secondary write limit is per hour (ADR-0011), so the report gives the busiest sliding hour. */
const HOUR_MS = 60 * 60_000;

/** The outcomes a review Run ends with once review passed: the PR was ready to merge at that moment. */
const READY_OUTCOMES = new Set(["merged", "merge-queued", "base-moved", "ready-for-review", "merge-refused", "checks-pending", "checks-failed"]); // review passed
/** Outcomes the factory follows with a retry or an Escalation (ADR-0012): a Ticket whose last Run ended so is stranded. */
const STRANDED_AFTER = new Set<string>(["failed", "heartbeat-lost"]);
const TROUBLE_OUTCOMES = ["failed", "heartbeat-lost", "stale", "escalated", "push-refused", "merge-refused"] as const;

/**
 * Statuses the GitHub App adapter turns into an ordinary answer, not an error: a 409 from merging `main` into a PR's
 * branch is the merge lane's "conflict" (ADR-0008), and a 404 (or 410) is "no such file, Ticket or collaborator".
 */
const EXPECTED_STATUSES: Readonly<Record<string, readonly number[]>> = {
  mergeBaseIntoBranch: [409],
  readFile: [404],
  readTicket: [404, 410],
  hasWriteAccess: [404],
};

/** Whether a GitHub request got a non-2xx status the adapter expects as an answer, such as a merge conflict. */
export function isExpectedCall(c: Pick<CallEntry, "step" | "status">): boolean {
  return EXPECTED_STATUSES[c.step]?.includes(c.status) ?? false;
}

/** Whether a GitHub request failed: a 4xx or 5xx the adapter doesn't expect as an answer, or a failed git command. */
export function isErrorCall(c: Pick<CallEntry, "step" | "method" | "status">): boolean {
  if (isExpectedCall(c)) return false;
  return c.status >= 400 || c.status < 0 || (c.method.startsWith("git") && c.status !== 0);
}

/** The value at percentile `p` (0 to 100) of `values`, by nearest rank. Undefined for no values. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

/** The most intervals open at once. An interval ending at the instant another starts doesn't overlap it. */
export function peakOverlap(intervals: readonly { readonly from: number; readonly to: number }[]): number {
  const edges = intervals.flatMap((i) => [
    { t: i.from, d: 1 },
    { t: i.to, d: -1 },
  ]);
  edges.sort((a, b) => a.t - b.t || a.d - b.d); // ends before starts at the same instant
  let open = 0;
  let peak = 0;
  for (const e of edges) {
    open += e.d;
    peak = Math.max(peak, open);
  }
  return peak;
}

/** The most entries in any one wall-clock minute. */
export function peakPerMinute(times: readonly Date[]): number {
  const counts = new Map<number, number>();
  for (const t of times) {
    const minute = Math.floor(t.getTime() / 60_000);
    counts.set(minute, (counts.get(minute) ?? 0) + 1);
  }
  return Math.max(0, ...counts.values());
}

/**
 * The most entries in any sliding window `windowMs` long, counted exactly over the entries' times, not by bucket, and
 * when the earliest such window starts. The window is half-open, so an entry exactly `windowMs` after its start falls
 * outside it. A busiest window can always be taken to start at an entry, so only those starts are tried.
 */
export function peakInWindow(times: readonly Date[], windowMs: number): { readonly count: number; readonly from?: Date } {
  const sorted = times.map((t) => t.getTime()).sort((a, b) => a - b);
  let best = 0;
  let bestFrom: number | undefined;
  let end = 0;
  for (let start = 0; start < sorted.length; start++) {
    while (end < sorted.length && sorted[end]! < sorted[start]! + windowMs) end++;
    if (end - start > best) {
      best = end - start;
      bestFrom = sorted[start];
    }
  }
  return bestFrom === undefined ? { count: 0 } : { count: best, from: new Date(bestFrom) };
}

/** A Ticket's key: Ticket numbers are per repo, so two repos' #1 are different Tickets. */
const ticketKey = (repo: string, number: number) => `${repo}#${number}`;

/** What became of a set of Tickets, from their Runs (in claim order) keyed by ticketKey. */
interface TicketStats {
  readonly merged: readonly TicketFacts[];
  readonly readyForReview: number;
  readonly escalated: number;
  readonly other: number;
  /** No Run at all: never claimed. The factory lost it, or never saw it (#20, load test a2). */
  readonly neverStarted: readonly TicketFacts[];
  /**
   * Its last Run failed or was lost, with nothing after it, so it was left with its Task label and no Run: the retry or
   * Escalation that should follow never came (#33, ADR-0012). Or its last Run's workflow failed after its outcome was
   * recorded: the Handoff, or the retry, that runFailed should raise never came (#34, ADR-0015).
   */
  readonly stranded: readonly TicketFacts[];
  /** Filed to merged, per merged Ticket. */
  readonly toMerge: readonly number[];
}

function ticketStats(tickets: readonly TicketFacts[], byTicket: ReadonlyMap<string, readonly RunOutcomeLogEntry[]>, failedAfter: ReadonlySet<string>): TicketStats {
  const runsOf = (t: TicketFacts) => byTicket.get(ticketKey(t.repo, t.number));
  const merged = tickets.filter((t) => t.mergedAt !== undefined);
  const started = tickets.filter((t) => runsOf(t));
  const open = started.filter((t) => !t.mergedAt);
  const isEscalated = (t: TicketFacts) => runsOf(t)!.some((r) => r.outcome === "escalated");
  const last = (t: TicketFacts) => runsOf(t)!.at(-1)!;
  return {
    merged,
    readyForReview: open.filter((t) => last(t).outcome === "ready-for-review").length,
    escalated: open.filter(isEscalated).length,
    other: open.filter((t) => last(t).outcome !== "ready-for-review" && !isEscalated(t)).length,
    neverStarted: tickets.filter((t) => !runsOf(t)),
    stranded: open.filter((t) => STRANDED_AFTER.has(last(t).outcome) || failedAfter.has(last(t).runId)),
    toMerge: merged.map((t) => t.mergedAt!.getTime() - t.createdAt.getTime()),
  };
}

export function loadReport(input: LoadReportInput): string {
  if (input.repos.length === 0) throw new Error("a load report needs at least one Target repo");
  const repos = new Set(input.repos);
  const stray = input.tickets.find((t) => !repos.has(t.repo));
  if (stray) throw new Error(`Ticket ${stray.repo}#${stray.number} is in a repo the report wasn't given`);
  const several = input.repos.length > 1;
  // `#12` for one repo, as before; `owner/name#12` when there are several.
  const name = (t: TicketFacts) => (several ? `${t.repo}#${t.number}` : `#${t.number}`);
  const ticketKeys = new Set(input.tickets.map((t) => ticketKey(t.repo, t.number)));
  // In claim order, so each Ticket's Runs read in the order they happened.
  const runs = input.outcomes
    .filter((o) => ticketKeys.has(ticketKey(o.repo, o.ticket)))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || Date.parse(a.finishedAt) - Date.parse(b.finishedAt));
  const runIds = new Set(runs.map((r) => r.runId));
  // A Run is logged once per runFailed or sweep that found it; it counts once.
  const failedAfter = new Set((input.failedAfterOutcome ?? []).map((f) => f.runId).filter((id) => runIds.has(id)));
  const byTicket = groupBy(runs, (r) => ticketKey(r.repo, r.ticket));
  const stats = ticketStats(input.tickets, byTicket, failedAfter);
  const merged = stats.merged;
  const lines: string[] = [];
  const out = (line = "") => lines.push(line);

  out(`# Load test ${input.runId}`);
  out();
  if (input.description) {
    out(`${input.description}.`);
    out();
  }
  out(`${several ? "Target repos" : "Target repo"} ${input.repos.map((r) => `\`${r}\``).join(", ")}, from ${iso(input.window.from)} to ${iso(input.window.to)}.`);
  out();

  // --- Tickets ---
  out("## Tickets");
  out();
  out(table(["Filed", "Merged", "Ready for review", "Escalated", "Other", "Never started"], [[
    input.tickets.length,
    merged.length,
    stats.readyForReview,
    stats.escalated,
    stats.other,
    stats.neverStarted.length,
  ]]));
  out();
  if (stats.neverStarted.length > 0) {
    out(`**Never started: ${stats.neverStarted.map(name).join(", ")}.** The factory recorded no Run for these. Check the core's log for failed polls, and the stalled-intake alarm.`);
    out();
  }
  if (stats.stranded.length > 0) {
    out(
      `**Stranded: ${stats.stranded.map(name).join(", ")}.** Each one's last Run failed or lost its heartbeat, or its workflow failed after its outcome was recorded, ` +
        `and no Run, retry or Escalation followed it. Check the core's log for that Run's runFailed or sweep.`,
    );
    out();
  }
  out(`Filed to merged: ${spread(stats.toMerge, minutes)}.`);
  if (merged.length > 0) {
    const firstFiled = Math.min(...input.tickets.map((t) => t.createdAt.getTime()));
    const lastMerged = Math.max(...merged.map((t) => t.mergedAt!.getTime()));
    out(`First Ticket filed to last merge: ${minutes(lastMerged - firstFiled)}.`);
  }
  out();

  // --- Per repo (#40): each repo has its own merge lane and share of slots, so each gets its own line ---
  if (several) {
    out("## Per repo");
    out();
    out(
      "Each repo has its own merge lane and its own share of the slots. Peak slots is the most of the repo's Runs holding a slot at once. " +
        "Requests and writes are the GitHub requests made for that repo, polls included.",
    );
    out();
    const windowCalls = input.calls.filter((c) => c.at >= input.window.from && c.at <= input.window.to);
    out(
      table(
        ["Repo", "Filed", "Merged", "Never started", "Stranded", "Runs", "Filed to merged p50 / p90 / max", "Merges per hour", "Peak slots", "Requests", "Writes", "Writes per Ticket"],
        input.repos.map((repo) => {
          const tickets = input.tickets.filter((t) => t.repo === repo);
          const s = ticketStats(tickets, byTicket, failedAfter);
          const repoRuns = runs.filter((r) => r.repo === repo);
          const repoCalls = windowCalls.filter((c) => c.repo === repo);
          const writes = repoCalls.filter((c) => c.write).length;
          return [
            repo,
            tickets.length,
            s.merged.length,
            s.neverStarted.length,
            s.stranded.length,
            repoRuns.length,
            spread(s.toMerge, minutes),
            mergesPerHour(tickets, s.merged),
            peakOverlap(holdingSlots(repoRuns)),
            repoCalls.length,
            writes,
            tickets.length === 0 ? "n/a" : (writes / tickets.length).toFixed(1),
          ];
        }),
      ),
    );
    out();
  }

  // --- Runs by Task ---
  out("## Runs by Task");
  out();
  out("Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.");
  out();
  const tasks = [...groupBy(runs, (r) => r.task)].sort(([a], [b]) => a.localeCompare(b));
  out(
    table(
      ["Task", "Runs", "Outcomes", "Queue wait p50 / p90 / max", "Runner start p50 / p90 / max", "Work p50 / p90 / max"],
      tasks.map(([task, rs]) => [
        task,
        rs.length,
        [...groupBy(rs, (r) => r.outcome)].map(([o, list]) => `${o} ${list.length}`).join(", "),
        spread(defined(rs.map((r) => r.queueWaitMs)), seconds),
        spread(defined(rs.map((r) => r.runnerStartMs)), seconds),
        spread(defined(rs.map((r) => (r.runnerStartedAt ? Date.parse(r.finishedAt) - Date.parse(r.runnerStartedAt) : undefined))), minutes),
      ]),
    ),
  );
  out();

  // --- Concurrency ---
  const holding = holdingSlots(runs);
  const waiting = runs.map((r) => ({ from: Date.parse(r.startedAt), to: r.slotAcquiredAt ? Date.parse(r.slotAcquiredAt) : Date.parse(r.finishedAt) })).filter((i) => i.to > i.from);
  out("## Concurrency");
  out();
  out(`Peak Runs holding a slot: ${peakOverlap(holding)}${input.cap === undefined ? "" : ` (cap ${input.cap})`}. Peak Runs waiting for one: ${peakOverlap(waiting)}.`);
  out();

  // --- Merge churn ---
  const churn = [...byTicket].map(([, rs]) => {
    const first = rs.findIndex((r) => r.outcome === "base-moved");
    const after = first < 0 ? [] : rs.slice(first + 1);
    return { baseMoved: rs.filter((r) => r.outcome === "base-moved").length, runs: after.length, ms: sum(after.map((r) => r.durationMs)) };
  });
  const readyAt = runs.filter((r) => r.task === "review" && READY_OUTCOMES.has(r.outcome)).map((r) => Date.parse(r.finishedAt));
  out("## Merge churn");
  out();
  out(
    table(
      ["base-moved outcomes", "Tickets hit", "Runs after a base move", "Run-minutes after a base move", "Runs per merged Ticket (mean / max)"],
      [[
        sum(churn.map((c) => c.baseMoved)),
        churn.filter((c) => c.baseMoved > 0).length,
        sum(churn.map((c) => c.runs)),
        (sum(churn.map((c) => c.ms)) / 60_000).toFixed(1),
        merged.length === 0
          ? "n/a"
          : `${(sum(merged.map((t) => byTicket.get(ticketKey(t.repo, t.number))?.length ?? 0)) / merged.length).toFixed(1)} / ${Math.max(...merged.map((t) => byTicket.get(ticketKey(t.repo, t.number))?.length ?? 0))}`,
      ]],
    ),
  );
  if (readyAt.length > 0 && merged.length > 0) {
    out();
    out(`First PR ready to merge to last merge: ${minutes(Math.max(...merged.map((t) => t.mergedAt!.getTime())) - Math.min(...readyAt))}.`);
  }
  out();

  // --- Trouble ---
  out("## Failures, reclaims and Escalations");
  out();
  // The last column counts Runs whose workflow failed after their outcome; each is also counted by that outcome (#34).
  out(table([...TROUBLE_OUTCOMES, "failed after outcome"], [[...TROUBLE_OUTCOMES.map((o) => runs.filter((r) => r.outcome === o).length), failedAfter.size]]));
  out();

  // --- GitHub ---
  const calls = input.calls.filter((c) => c.at >= input.window.from && c.at <= input.window.to);
  const writes = calls.filter((c) => c.write);
  const limited = calls.filter((c) => c.status === 403 || c.status === 429);
  const retryAfter = defined(calls.map((c) => c.retryAfterSec));
  const remaining = defined(calls.map((c) => c.rateLimitRemaining));
  const peakHour = peakInWindow(writes.map((c) => c.at), HOUR_MS);
  const ownCount = (input.writeBudget ?? []).filter((b) => b.at >= input.window.from && b.at <= input.window.to).map((b) => b.usedLastHour);
  out("## GitHub requests");
  out();
  out(
    "Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed. " +
      "Peak writes / 60 min is the most writes in any sliding hour, GitHub's limit's period (ADR-0011), and when that hour began. " +
      "The factory's own count is the most `usedLastHour` its `write-budget` entries saw, at each poll and sweep.",
  );
  out();
  out(
    table(
      ["Requests", "Writes", "Writes per Ticket", "Peak requests / min", "Peak writes / min", "Peak writes / 60 min", "Peak writes / 60 min, factory's own count", "403 or 429", "retry-after seen (max s)", "Lowest rate-limit remaining"],
      [[
        calls.length,
        writes.length,
        input.tickets.length === 0 ? "n/a" : (writes.length / input.tickets.length).toFixed(1),
        peakPerMinute(calls.map((c) => c.at)),
        peakPerMinute(writes.map((c) => c.at)),
        peakHour.from === undefined ? 0 : `${peakHour.count} from ${iso(peakHour.from)}`,
        ownCount.length === 0 ? "n/a" : Math.max(...ownCount),
        limited.length,
        retryAfter.length === 0 ? "0" : `${retryAfter.length} (${Math.max(...retryAfter)})`,
        remaining.length === 0 ? "n/a" : Math.min(...remaining),
      ]],
    ),
  );
  out();
  const steps = [...groupBy(calls, (c) => c.step)].sort(([, a], [, b]) => b.length - a.length);
  out("A merge conflict (409) or a not-found (404) is an answer the factory expects, so it is counted apart from errors.");
  out();
  out(
    table(
      // A 304 is a conditional listing's "nothing changed" (#35): neither an error nor, GitHub says, a rate-limit cost.
      ["Step", "Requests", "Writes", "Errors (4xx/5xx, or git failures)", "Expected answers (409 conflict, 404 not found)", "Not modified (304)"],
      steps.map(([step, cs]) => [step, cs.length, cs.filter((c) => c.write).length, cs.filter(isErrorCall).length, cs.filter(isExpectedCall).length, cs.filter((c) => c.status === 304).length]),
    ),
  );
  out();

  // --- Metrics ---
  if (input.metrics && input.metrics.length > 0) {
    out("## CloudWatch metrics (sums over the window)");
    out();
    out(table(["Metric", "Sum"], input.metrics.map((m) => [m.label, m.sum])));
    out();
  }

  return lines.join("\n");
}

/** When each Run held its slot: from taking it to its outcome. */
function holdingSlots(runs: readonly RunOutcomeLogEntry[]): { from: number; to: number }[] {
  return runs.filter((r) => r.slotAcquiredAt).map((r) => ({ from: Date.parse(r.slotAcquiredAt!), to: Date.parse(r.finishedAt) }));
}

/** Merges an hour, from the first Ticket filed to the last merge. */
function mergesPerHour(tickets: readonly TicketFacts[], merged: readonly TicketFacts[]): string {
  if (merged.length === 0) return "n/a";
  const ms = Math.max(...merged.map((t) => t.mergedAt!.getTime())) - Math.min(...tickets.map((t) => t.createdAt.getTime()));
  return ms <= 0 ? "n/a" : ((merged.length * HOUR_MS) / ms).toFixed(1);
}

function table(head: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  const row = (cells: readonly (string | number)[]) => `| ${cells.map((c) => String(c).replaceAll("|", "\\|")).join(" | ")} |`;
  return [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
}

function spread(values: readonly number[], unit: (ms: number) => string): string {
  if (values.length === 0) return "n/a";
  return [50, 90, 100].map((p) => unit(percentile(values, p)!)).join(" / ");
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(0)} s`;
}

function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)} min`;
}

function iso(d: Date): string {
  return d.toISOString().replace(".000Z", "Z");
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function defined<T>(values: readonly (T | undefined)[]): T[] {
  return values.filter((v): v is T => v !== undefined);
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  return groups;
}
