// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import type { RunOutcomeLogEntry } from "../../src/adapters/run-outcome-log.js";
import { RUN_FAILED_AFTER_OUTCOME_EVENT, type FailedAfterOutcome } from "../../src/core/factory-core.js";
import type { RunOutcome, Task } from "../../src/core/ports.js";
import { loadReport, peakInWindow, peakOverlap, peakPerMinute, percentile, type CallEntry } from "../../scripts/load/report-lib.js";

const REPO = "factory-org/load";
const T0 = Date.parse("2026-12-10T12:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000);
let n = 0;

/** One Run: claimed at `claim` s, slot at `slot`, Runner first seen at `runner`, outcome at `finish`. */
function run(ticket: number, task: Task, outcome: RunOutcome, claim: number, slot: number | undefined, runner: number | undefined, finish: number): RunOutcomeLogEntry {
  return {
    event: "run-outcome",
    runId: `run-${++n}`,
    repo: REPO,
    ticket,
    task,
    outcome,
    startedAt: at(claim).toISOString(),
    finishedAt: at(finish).toISOString(),
    durationMs: (finish - claim) * 1000,
    ...(slot === undefined ? {} : { slotAcquiredAt: at(slot).toISOString(), queueWaitMs: (slot - claim) * 1000 }),
    ...(runner === undefined || slot === undefined ? {} : { runnerStartedAt: at(runner).toISOString(), runnerStartMs: (runner - slot) * 1000 }),
  };
}

function call(s: number, step: string, write: boolean, extra: Partial<CallEntry> = {}): CallEntry {
  return { event: "github-call", at: at(s), step, method: write ? "POST" : "GET", path: "/x", status: 200, write, durationMs: 100, ...extra };
}

describe("the load-test report (#19)", () => {
  it("computes percentiles by nearest rank, peak overlap and peak per minute", () => {
    expect(percentile([], 50)).toBeUndefined();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 90)).toBe(5);
    expect(peakOverlap([{ from: 0, to: 10 }, { from: 10, to: 20 }, { from: 5, to: 15 }])).toBe(2); // touching ends don't overlap
    expect(peakPerMinute([at(0), at(30), at(59), at(60)])).toBe(3);
  });

  describe("peakInWindow, the most entries in any sliding window", () => {
    const HOUR = 60 * 60_000;
    const min = (m: number) => at(m * 60);

    it("finds none in an empty input", () => {
      expect(peakInWindow([], HOUR)).toEqual({ count: 0 });
    });

    it("finds one in a single entry, in the window that starts at it", () => {
      expect(peakInWindow([min(5)], HOUR)).toEqual({ count: 1, from: min(5) });
    });

    it("counts a burst that straddles a wall-clock hour as one window, unlike bucketing by the hour", () => {
      // 3 entries late in one clock hour and 3 early in the next: no clock hour holds more than 3, a sliding hour holds 6.
      const times = [min(50), min(55), min(59), min(61), min(65), min(70)];
      expect(peakInWindow(times, HOUR)).toEqual({ count: 6, from: min(50) });
    });

    it("treats the window as half-open: an entry exactly 60 minutes after the first falls outside it", () => {
      expect(peakInWindow([min(0), min(30), min(60)], HOUR)).toEqual({ count: 2, from: min(0) });
      expect(peakInWindow([min(0), min(30), at(60 * 60 - 0.001)], HOUR).count).toBe(3);
    });

    it("picks the busier of two bursts more than a window apart, and the earliest start among ties", () => {
      const first = [min(0), min(10), min(20)];
      const second = [min(100), min(101), min(102), min(103)];
      expect(peakInWindow([...second, ...first], HOUR)).toEqual({ count: 4, from: min(100) }); // unsorted input
      expect(peakInWindow([min(0), min(10), min(100), min(110)], HOUR)).toEqual({ count: 2, from: min(0) });
    });

    it("joins the tail of one burst to the head of the next when they fall within a window", () => {
      // Burst A at 0-10 min (4 entries), burst B at 65-68 min (4 entries): neither alone wins; the window from 10 min
      // takes A's last entry and all of B.
      const times = [min(0), min(1), min(2), min(10), min(65), min(66), min(67), min(68)];
      expect(peakInWindow(times, HOUR)).toEqual({ count: 5, from: min(10) });
    });

    it("counts entries at the same instant separately", () => {
      expect(peakInWindow([min(1), min(1), min(1)], HOUR)).toEqual({ count: 3, from: min(1) });
    });
  });

  it("reports Tickets, Run timings, concurrency, merge churn, failures and GitHub requests from what the factory logged", () => {
    const outcomes = [
      // Ticket 1: the shortest path to a merge
      run(1, "implement", "pr-opened", 0, 0, 5, 60),
      run(1, "verify", "verify-passed", 60, 60, 63, 120),
      run(1, "review", "merged", 120, 120, 125, 180),
      // Ticket 2: main moved under it once, costing a rework, a Verify and a review
      run(2, "implement", "pr-opened", 0, 0, 4, 70),
      run(2, "verify", "verify-passed", 70, 70, 73, 130),
      run(2, "review", "base-moved", 130, 130, 134, 190),
      run(2, "rework", "pr-updated", 190, 190, 195, 260),
      run(2, "verify", "verify-passed", 260, 260, 262, 300),
      run(2, "review", "merged", 300, 300, 303, 360),
      // Ticket 3: queued behind the cap for a minute, then its Run failed
      run(3, "implement", "failed", 0, 60, 66, 150),
      // another repo's Run and a Ticket outside the load run are ignored
      { ...run(1, "implement", "failed", 0, 0, 1, 10), repo: "factory-org/other" },
      run(99, "implement", "failed", 0, 0, 1, 10),
    ];
    const calls = [
      call(30, "listActivity", false),
      call(40, "readTicket", false, { rateLimitRemaining: 4990 }),
      call(70, "openPullRequest", true),
      call(80, "postCheckRun", true, { rateLimitRemaining: 4985 }),
      call(90, "labelTicket", true),
      call(180, "commentOnTicket", true, { status: 403, retryAfterSec: 60 }),
      call(200, "mergeBaseIntoBranch", true, { status: 409 }), // the merge lane's conflict: an answer, not an error (#30)
      call(-600, "listActivity", false), // before the window
    ];

    const report = loadReport({
      runId: "t1",
      repos: [REPO],
      description: "phase A: stub agent, cap 3",
      cap: 3,
      window: { from: at(-60), to: at(400) },
      tickets: [
        { repo: REPO, number: 1, createdAt: at(0), mergedAt: at(180) },
        { repo: REPO, number: 2, createdAt: at(0), mergedAt: at(360) },
        { repo: REPO, number: 3, createdAt: at(0) },
      ],
      outcomes,
      calls,
      metrics: [{ label: "Bedrock InvocationThrottles (claude-opus-5-5)", sum: 4 }],
      writeBudget: [
        { at: at(100), usedLastHour: 2 },
        { at: at(300), usedLastHour: 5 },
        { at: at(-600), usedLastHour: 99 }, // before the window
      ],
    });

    expect(report).toContain("# Load test t1");
    expect(report).toContain("phase A: stub agent, cap 3.");
    expect(report).toContain("| 3 | 2 | 0 | 0 | 1 | 0 |"); // filed, merged, ready, escalated, other, never started
    expect(report).not.toContain("Never started:");
    expect(report).toContain("**Stranded: #3.**"); // its Run failed, and no retry or Escalation followed (#33)
    expect(report).toContain("Filed to merged: 3.0 min / 6.0 min / 6.0 min.");
    expect(report).toContain("First Ticket filed to last merge: 6.0 min.");
    expect(report).toContain("| implement | 3 | pr-opened 2, failed 1 | 0 s / 60 s / 60 s | 5 s / 6 s / 6 s | 1.1 min / 1.4 min / 1.4 min |");
    expect(report).toContain("Peak Runs holding a slot: 3 (cap 3). Peak Runs waiting for one: 1.");
    expect(report).toContain("| 1 | 1 | 3 | 2.8 | 4.5 / 6 |"); // base-moved, Tickets hit, Runs after, Run-minutes after, Runs per merged Ticket
    expect(report).toContain("First PR ready to merge to last merge: 3.0 min.");
    expect(report).toContain("| 1 | 0 | 0 | 0 | 0 | 0 | 0 |"); // failed, heartbeat-lost, stale, escalated, push-refused, merge-refused, failed after outcome
    expect(report).toContain(
      "| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | Peak writes / 60 min | Peak writes / 60 min, factory's own count | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |",
    );
    // Five writes from 70 s to 200 s: the busiest hour starts at the first; the factory's own count saw at most 5.
    expect(report).toContain("| 7 | 5 | 1.7 | 3 | 3 | 5 from 2026-12-10T12:01:10Z | 5 | 1 | 1 (60) | 4985 |");
    expect(report).toContain("| commentOnTicket | 1 | 1 | 1 | 0 |");
    expect(report).toContain("| mergeBaseIntoBranch | 1 | 1 | 0 | 1 |");
    expect(report).toContain("| Bedrock InvocationThrottles (claude-opus-5-5) | 4 |");
  });

  it("doesn't count a Ticket as stranded once a retry or an Escalation followed its failed Run (#33)", () => {
    const report = loadReport({
      runId: "t3",
      repos: [REPO],
      window: { from: at(0), to: at(600) },
      tickets: [
        { repo: REPO, number: 1, createdAt: at(0), mergedAt: at(500) },
        { repo: REPO, number: 2, createdAt: at(0) },
        { repo: REPO, number: 3, createdAt: at(0) },
      ],
      outcomes: [
        run(1, "implement", "failed", 0, 0, 5, 60), // retried, and merged
        run(1, "implement", "pr-opened", 60, 60, 65, 120),
        run(2, "implement", "heartbeat-lost", 0, 0, 5, 400), // retries spent: escalated
        run(2, "implement", "escalated", 400, undefined, undefined, 400),
        run(3, "implement", "heartbeat-lost", 0, 0, 5, 400), // nothing followed
      ],
      calls: [],
    });
    expect(report).toContain("**Stranded: #3.**");
    expect(report).not.toMatch(/Stranded: .*#[12]\b/);
  });

  it("counts Runs whose workflow failed after their outcome, and calls a Ticket stranded if nothing followed one (#34)", () => {
    const after = (r: RunOutcomeLogEntry, finished: boolean): FailedAfterOutcome => ({
      event: RUN_FAILED_AFTER_OUTCOME_EVENT,
      runId: r.runId,
      repo: r.repo,
      ticket: r.ticket,
      task: r.task,
      outcome: r.outcome,
      by: "runFailed",
      finished,
    });
    const recovered = run(1, "implement", "pr-opened", 0, 0, 5, 60);
    const lost = run(2, "implement", "pr-opened", 0, 0, 5, 60); // a4's #746: a draft PR, and no Verify after it
    const report = loadReport({
      runId: "t4",
      repos: [REPO],
      window: { from: at(0), to: at(600) },
      tickets: [
        { repo: REPO, number: 1, createdAt: at(0), mergedAt: at(300) },
        { repo: REPO, number: 2, createdAt: at(0) },
      ],
      outcomes: [recovered, run(1, "verify", "verify-passed", 60, 60, 63, 120), run(1, "review", "merged", 120, 120, 125, 180), lost],
      failedAfterOutcome: [after(recovered, true), after(lost, false), { ...after(lost, false), runId: "run-elsewhere", repo: "factory-org/other" }],
      calls: [],
    });
    expect(report).toContain("| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused | failed after outcome |");
    expect(report).toContain("| 0 | 0 | 0 | 0 | 0 | 0 | 2 |");
    expect(report).toContain("**Stranded: #2.**");
    expect(report).toContain("workflow failed after its outcome was recorded");
    expect(report).not.toMatch(/Stranded: .*#1\b/);
  });

  it("counts a listing's 304 as not modified, apart from errors and expected answers (#35)", () => {
    const report = loadReport({
      runId: "t5",
      repos: [REPO],
      window: { from: at(0), to: at(600) },
      tickets: [],
      outcomes: [],
      calls: [call(10, "listActivity", false), call(70, "listActivity", false, { status: 304 }), call(130, "listActivity", false, { status: 304 }), call(140, "readFile", false, { status: 404 })],
    });
    expect(report).toContain("| Step | Requests | Writes | Errors (4xx/5xx, or git failures) | Expected answers (409 conflict, 404 not found) | Not modified (304) |");
    expect(report).toContain("| listActivity | 3 | 0 | 0 | 0 | 2 |");
    expect(report).toContain("| readFile | 1 | 0 | 0 | 1 | 0 |");
  });

  it("still writes a report when nothing has merged or been logged yet", () => {
    const report = loadReport({ runId: "t2", repos: [REPO], window: { from: at(0), to: at(60) }, tickets: [{ repo: REPO, number: 1, createdAt: at(0) }], outcomes: [], calls: [] });
    expect(report).toContain("Filed to merged: n/a.");
    expect(report).toContain("| 1 | 0 | 0 | 0 | 0 | 1 |");
    expect(report).toContain("**Never started: #1.**"); // the factory never claimed it (#20)
    expect(report).toContain("Peak Runs holding a slot: 0. Peak Runs waiting for one: 0.");
    expect(report).toContain("| 0 | 0 | 0.0 | 0 | 0 | 0 | n/a | 0 | 0 | n/a |"); // no writes, and no write-budget entries
    expect(report).toContain("Target repo `factory-org/load`, from");
    expect(report).not.toContain("## Per repo"); // one repo: the totals are its figures
  });

  describe("across several Target repos (#40)", () => {
    const OTHER = "factory-org/load-2";
    const inOther = (r: RunOutcomeLogEntry): RunOutcomeLogEntry => ({ ...r, repo: OTHER });

    function twoRepoReport() {
      return loadReport({
        runId: "m1",
        repos: [REPO, OTHER],
        window: { from: at(0), to: at(600) },
        // Both repos have a #1: they are different Tickets.
        tickets: [
          { repo: REPO, number: 1, createdAt: at(0), mergedAt: at(180) },
          { repo: REPO, number: 2, createdAt: at(0) },
          { repo: OTHER, number: 1, createdAt: at(0) },
        ],
        outcomes: [
          run(1, "implement", "pr-opened", 0, 0, 5, 60),
          run(1, "verify", "verify-passed", 60, 60, 63, 120),
          run(1, "review", "merged", 120, 120, 125, 180),
          inOther(run(1, "implement", "failed", 0, 0, 5, 90)), // nothing followed: stranded
          { ...run(1, "implement", "failed", 0, 0, 1, 10), repo: "factory-org/not-in-the-run" },
        ],
        calls: [
          call(10, "listActivity", false, { repo: REPO }),
          call(10, "listActivity", false, { repo: OTHER }),
          call(70, "openPullRequest", true, { repo: REPO }),
          call(80, "postCheckRun", true, { repo: REPO }),
          call(90, "commentOnTicket", true, { repo: OTHER }),
        ],
      });
    }

    it("names both repos, and keys Tickets by repo and number", () => {
      const report = twoRepoReport();
      expect(report).toContain("Target repos `factory-org/load`, `factory-org/load-2`, from");
      expect(report).toContain("| 3 | 1 | 0 | 0 | 1 | 1 |"); // filed, merged, ready, escalated, other, never started
      expect(report).toContain("**Never started: factory-org/load#2.**");
      expect(report).toContain("**Stranded: factory-org/load-2#1.**"); // not factory-org/load#1, which merged
      expect(report).toContain("| implement | 2 | pr-opened 1, failed 1 |"); // the repo outside the run is left out
    });

    it("reports each repo on its own line, and every request in the totals", () => {
      const report = twoRepoReport();
      expect(report).toContain("## Per repo");
      expect(report).toContain(
        "| Repo | Filed | Merged | Never started | Stranded | Runs | Filed to merged p50 / p90 / max | Merges per hour | Peak slots | Requests | Writes | Writes per Ticket |",
      );
      // One merge 3 minutes after the first Ticket: 20 an hour. Its three Runs held a slot one after another.
      expect(report).toContain("| factory-org/load | 2 | 1 | 1 | 0 | 3 | 3.0 min / 3.0 min / 3.0 min | 20.0 | 1 | 3 | 2 | 1.0 |");
      expect(report).toContain("| factory-org/load-2 | 1 | 0 | 0 | 1 | 1 | n/a | n/a | 1 | 2 | 1 | 1.0 |");
      expect(report).toContain("Peak Runs holding a slot: 2."); // across both repos
      expect(report).toMatch(/\| 5 \| 3 \| 1\.0 \|/); // requests, writes, writes per Ticket, in total
    });

    it("refuses a Ticket from a repo it wasn't given", () => {
      expect(() => loadReport({ runId: "m2", repos: [REPO], window: { from: at(0), to: at(60) }, tickets: [{ repo: OTHER, number: 1, createdAt: at(0) }], outcomes: [], calls: [] })).toThrow(/factory-org\/load-2#1/);
      expect(() => loadReport({ runId: "m3", repos: [], window: { from: at(0), to: at(60) }, tickets: [], outcomes: [], calls: [] })).toThrow();
    });
  });
});
