// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type { Bundle, CheckResult, GitHubEvent, LaneEntry, LedgerRecord, MergeLaneEntry, MergeTurn, Ports, RunOutcome, RunRecord, SlotResult, Task, TicketContent, TicketRef, Trigger } from "./ports.js";
import { CHECK_RECIPE_PATH, humanMergeReasons } from "./human-merge.js";
import { defineTargetRepos, type TargetRepoRegistry } from "./target-repos.js";
import { ADMISSION_HORIZON_MS, admitsNewWork, WRITES_TO_MERGE, writesInLastHour, writesToMerge, type WriteBudgetView } from "./write-budget.js";

/**
 * How far before "now" a caught-up poll sets the next poll to read from, and how far back the very first poll reads.
 * Polls deliberately overlap, because GitHub's listings can lag; Trigger IDs make rereading safe (ADR-0007).
 */
export const POLL_OVERLAP_MS = 5 * 60_000;

/**
 * The most new Triggers one poll claims. After an outage, a backlog is worked off over several polls, each moving the
 * cursor up to the first event it didn't handle, so no poll runs long enough to time out and leave the cursor stuck.
 * Only claims count: an event the Ledger already holds costs one read, and counting those let 200 handled events that
 * share the cursor's timestamp fill every later poll, so the cursor never moved again (#37).
 */
export const MAX_CLAIMS_PER_POLL = 200;

/** What one try at fast-forwarding `main` came to (ADR-0004, ADR-0008, ADR-0019). */
type MergeStep = "merged" | "merge-refused" | "base-moved" | "checks-pending" | "checks-failed";

/** Every Target repo merges into `main`. */
const BASE_BRANCH = "main";

/** The factory's check run, the one required check on `main` (ADR-0003). */
const VERIFY_CHECK_NAME = "factory/verify";

/** Marks a PR the factory must never merge itself. */
const HUMAN_MERGE_LABEL = "factory:needs-human-merge";

/** The most comment text a Trigger carries into the Ledger and the Run, so a huge comment can't bloat either. */
const MAX_COMMENT_CHARS = 8_000;

/** Escalation hands a Ticket to a human by labelling it with this. */
const ESCALATION_LABEL = "ready-for-human";

const TASK_LABELS: Readonly<Record<string, Task>> = {
  "agent:explore": "explore",
  "agent:implement": "implement",
};

/** The log event a finished poll writes: the stalled-intake alarm fires when none arrives (ADR-0007). */
export const POLL_EVENT = "poll-finished";

/** What one poll did, for the log the stalled-intake alarm counts (ADR-0007). */
export interface PollSummary {
  /** Where this poll read GitHub activity from. */
  readonly from: Date;
  readonly events: number;
  readonly handled: number;
  /** Where the next poll reads from. */
  readonly next: Date;
  /**
   * False when the poll left work for the next one: it stopped at MAX_CLAIMS_PER_POLL, or GitHub's listing was cut
   * because the window was too long to read in one go (#44). The intake-behind alarm counts these.
   */
  readonly caughtUp: boolean;
  /** Set when the listing was cut: this poll read the window only up to here (#44). */
  readonly cutAt?: Date;
  /** The write budget once the poll was done, when admission is on (ADR-0011). */
  readonly writeBudget?: WriteBudgetReport;
}

/** The log event a poll or sweep writes with the write budget it saw (ADR-0011). */
export const WRITE_BUDGET_EVENT = "write-budget";

/** The write budget as a poll or sweep saw it, for the log. */
export interface WriteBudgetReport extends WriteBudgetView {
  /** The budget less the last hour's writes. */
  readonly remaining: number;
  /** Whether a new Ticket's first Run would be admitted now. */
  readonly admitting: boolean;
  /** Queued explore and implement Runs: new work, which admission holds back while the budget is short. */
  readonly newWorkQueued: number;
}

export interface FactoryCore {
  /**
   * Clock-driven entry point: observe GitHub activity since the poll cursor and start Runs for new Triggers. The cursor
   * moves only past events this poll handled, so a poll that fails, or never runs, loses nothing (ADR-0007).
   */
  poll(): Promise<PollSummary>;
  /** Runner callback: the Run's work is done and its commits are ready to fetch. */
  runFinished(event: { runId: string }): Promise<void>;
  /** Runner callback: the Run is still alive. */
  runHeartbeat(event: { runId: string }): Promise<void>;
  /**
   * Clock-driven entry point: reclaim the Claim and slot of every Run that stopped heartbeating and retry it
   * (ADR-0012), and report how long queued Runs have waited, for the starved-queue alarm (ADR-0009).
   */
  sweep(): Promise<SweepSummary>;
  /**
   * Workflow callback: the Run ended without finishing (its Runner or a step failed or timed out). Its Claim and slot
   * are released so the Ticket isn't held, and it is retried, or after `maxRunRetries` the Ticket is escalated
   * (ADR-0012). Nothing else is written to GitHub. Safe to repeat.
   *
   * A Run whose record has a finished outcome did its work and failed after it, perhaps before raising its Handoff or
   * moving the lane on: runFinished is run again, which is safe (ADR-0014), and if that fails too, the Run is retried
   * (#34, ADR-0015). The summary says so, for the log.
   */
  runFailed(event: { runId: string }): Promise<RunFailedSummary>;
}

/** The log event for a Run whose workflow failed after its outcome was recorded (#34, ADR-0015). */
export const RUN_FAILED_AFTER_OUTCOME_EVENT = "run-failed-after-outcome";

/** A Run that runFailed or the sweep found with a finished outcome recorded, and what the core did about it. */
export interface FailedAfterOutcome {
  readonly event: typeof RUN_FAILED_AFTER_OUTCOME_EVENT;
  readonly runId: string;
  readonly repo: string;
  readonly ticket: number;
  readonly task: Task;
  /** The outcome its record kept. */
  readonly outcome: RunOutcome;
  readonly by: "runFailed" | "sweep";
  /** True if running runFinished again finished the Run; false if that failed too, and the Run was retried instead. */
  readonly finished: boolean;
  /** Why finishing it again failed, when it did. */
  readonly error?: string;
}

/** What one runFailed did. */
export interface RunFailedSummary {
  /** Set when the Run's outcome had been recorded before its workflow failed. */
  readonly afterOutcome?: FailedAfterOutcome;
}

export interface FactoryOptions {
  /** Global cap on concurrent Runs. Runs over the cap are queued, not rejected. */
  readonly maxConcurrentRuns?: number;
  /** A Run silent for longer than this is presumed crashed and reclaimed by the sweep. */
  readonly heartbeatTimeoutMs?: number;
  /**
   * Runs one Ticket may have before the factory escalates it instead of starting another. Every Run counts, except
   * those the merge lane causes, which count toward `maxLaneRunsPerTicket` instead (ADR-0010).
   */
  readonly maxRunsPerTicket?: number;
  /**
   * Runs the merge lane may cause for one Ticket before the factory escalates it: lane Verify Runs, and the rework,
   * Verify and review of each round after a conflict or a failed lane Verify (ADR-0010).
   */
  readonly maxLaneRunsPerTicket?: number;
  /** The factory's own config of its Target repos. A repo it doesn't list is never Autonomous. */
  readonly targets?: TargetRepoRegistry;
  /** The order freed slots go to queued Runs. Default `stage` (ADR-0009); see `QueueOrder`. */
  readonly queueOrder?: QueueOrder;
  /**
   * GitHub writes an hour the factory keeps under (ADR-0011). When set, a new Ticket's first Run (explore or
   * implement) starts only if the writes it needs to merge fit, after those the Tickets already under way need; later
   * stages always start. Unset: no admission. The paced writer enforces the same budget on the writes themselves.
   */
  readonly hourlyWriteBudget?: number;
  /** How far ahead admission looks for writes sliding out of the hour (ADR-0011). Default ADMISSION_HORIZON_MS. */
  readonly admissionHorizonMs?: number;
  /**
   * Times the factory retries a Run that ended failed or heartbeat-lost, on the same Triggers, before it escalates the
   * Ticket instead (ADR-0012). Retries count toward the Run caps like any Run. Default DEFAULT_MAX_RUN_RETRIES.
   */
  readonly maxRunRetries?: number;
}

/**
 * How `startQueued` orders the queue (ADR-0009):
 * - `stage`, the default: the queued Run furthest along its Ticket goes first. The merge lane's Verify leads, then
 *   review, then a Ticket's Verify, then rework, and last explore and implement; oldest queued first within a stage.
 * - `fifo`: oldest queued first, whatever the Task. Kept for comparison in the simulation.
 */
export type QueueOrder = "fifo" | "stage";

/** Lower goes first under `stage`: the merge lane's Verify holds its repo's turn, so it leads. */
export function stageRank(run: RunRecord): number {
  if (run.task === "verify" && run.triggers.some((t) => t.mergeLane)) return 0;
  return { review: 1, verify: 2, rework: 3, explore: 4, implement: 4 }[run.task];
}

/** Orders queued Runs, given oldest queued first, as `order` says. The sort is stable, so ties stay oldest first. */
export function orderQueue(queued: readonly RunRecord[], order: QueueOrder): readonly RunRecord[] {
  if (order === "fifo") return queued;
  return [...queued].sort((a, b) => stageRank(a) - stageRank(b));
}

/** The log event a sweep writes for each Task with queued Runs: the starved-queue alarm reads these (ADR-0009). */
export const QUEUE_AGE_EVENT = "queue-age";

/** The oldest queued Run of one Task, as a sweep saw it. */
export interface QueueAge {
  readonly task: Task;
  /** Runs of this Task waiting for a slot. */
  readonly queued: number;
  /** How long the oldest of them has waited since it was Claimed. */
  readonly oldestWaitMs: number;
}

/** The log event a sweep writes for each stranded Ticket: the stranded-Ticket alarm counts these (#38). */
export const STRANDED_TICKET_EVENT = "stranded-ticket";

/**
 * How long a Ticket may sit with no Run, after an outcome that should have led to one, before the sweep calls it
 * stranded (#38). A Handoff is claimed before its Run's slot is freed, and a crash in between is finished by the sweep
 * within a heartbeat timeout (ADR-0016), so a gap this long is a bug, not a wait.
 */
export const STRANDED_AFTER_MS = 30 * 60_000;

/** Outcomes that leave a Ticket with no Run by design: it merged, or it waits on a human. */
const SETTLED_OUTCOMES: ReadonlySet<RunOutcome> = new Set(["merged", "ready-for-review", "escalated", "merge-refused", "push-refused", "checks-failed"]);

/** A Ticket the sweep found stranded: its last Run's outcome called for another Run, and none came (#38). */
export interface StrandedTicket {
  readonly event: typeof STRANDED_TICKET_EVENT;
  readonly repo: string;
  readonly ticket: number;
  /** The Run whose Claim was released last. */
  readonly runId: string;
  /** That Run's outcome; unset if it recorded none. */
  readonly outcome?: RunOutcome;
  readonly idleMinutes: number;
}

/** What one sweep did. */
export interface SweepSummary {
  /** One entry per Task with queued Runs; a Task with none is left out. */
  readonly queueAges: readonly QueueAge[];
  /** The write budget once the sweep was done, when admission is on (ADR-0011). */
  readonly writeBudget?: WriteBudgetReport;
  /** Runs the sweep reclaimed that had a finished outcome recorded (#34). Left out when there are none. */
  readonly afterOutcome?: readonly FailedAfterOutcome[];
  /** Tickets left with no Run for STRANDED_AFTER_MS after an outcome that called for one (#38). Left out when none. */
  readonly stranded?: readonly StrandedTicket[];
}

/** The oldest queued Run's wait per Task, from the queue as the Ledger lists it. */
export function queueAges(queued: readonly RunRecord[], now: Date): readonly QueueAge[] {
  const byTask = new Map<Task, { queued: number; oldestWaitMs: number }>();
  for (const run of queued) {
    const waitMs = Math.max(0, now.getTime() - run.startedAt.getTime());
    const seen = byTask.get(run.task);
    byTask.set(run.task, { queued: (seen?.queued ?? 0) + 1, oldestWaitMs: Math.max(seen?.oldestWaitMs ?? 0, waitMs) });
  }
  return [...byTask].map(([task, age]) => ({ task, ...age }));
}

const DEFAULT_MAX_CONCURRENT_RUNS = 10;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_RUNS_PER_TICKET = 10;
/** Three full rounds (a lane Verify, then rework, Verify, review and lane Verify three times) and two retries. */
const DEFAULT_MAX_LANE_RUNS_PER_TICKET = 15;
/** A Run that fails is tried twice more, three tries in all, before its Ticket goes to a human (ADR-0012). */
export const DEFAULT_MAX_RUN_RETRIES = 2;

/**
 * A merge turn held this long with no Verify Run recorded on it belongs to a core invocation that crashed between
 * taking the turn and starting the Run; the sweep frees it so the lane moves again (ADR-0008).
 */
export const MERGE_TURN_TIMEOUT_MS = 10 * 60_000;

export function createFactoryCore(ports: Ports, options: FactoryOptions = {}): FactoryCore {
  const { github, runner, ledger, clock } = ports;
  const maxConcurrentRuns = options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const maxRunsPerTicket = options.maxRunsPerTicket ?? DEFAULT_MAX_RUNS_PER_TICKET;
  const maxLaneRunsPerTicket = options.maxLaneRunsPerTicket ?? DEFAULT_MAX_LANE_RUNS_PER_TICKET;
  const maxRunRetries = options.maxRunRetries ?? DEFAULT_MAX_RUN_RETRIES;
  const targets = options.targets ?? defineTargetRepos([]);
  const queueOrder = options.queueOrder ?? "stage";
  const hourlyWriteBudget = options.hourlyWriteBudget;
  const admissionHorizonMs = options.admissionHorizonMs ?? ADMISSION_HORIZON_MS;
  /** Set while a poll handles its events: new work it claims is admitted once, at the poll's end. */
  let polling = false;

  /**
   * Gives the Run's Ledger record its outcome, with timing and the Run's PR link: the one GitHub gave the factory
   * for the PR this Run pushed to, or else the newest one its Triggers carry. False if the record already had one.
   */
  async function recordOutcome(run: RunRecord, outcome: RunOutcome, extra: { prUrl?: string; bundle?: Bundle } = {}, finishedAt = clock.now()): Promise<boolean> {
    const prUrl = extra.prUrl ?? prUrlOf(run);
    return ledger.recordOutcome({
      runId: run.runId,
      repo: run.repo,
      ticket: run.ticket,
      task: run.task,
      outcome,
      ...(prUrl === undefined ? {} : { prUrl }),
      ...(extra.bundle === undefined ? {} : { bundle: extra.bundle }),
      startedAt: run.startedAt,
      finishedAt,
    });
  }

  /** The one path every Trigger, observed or Handoff, takes to become a Run: Claim, then a slot, then start. */
  async function claimAndStart(trigger: Trigger, now: Date): Promise<void> {
    const claim = await ledger.claim(trigger, now);
    if (claim.outcome === "claimed") await startRun(claim.run);
  }

  /** Verify checks the newest PR head it was asked about, using the Check recipe from the base branch. */
  async function verifyInputs(run: RunRecord): Promise<{ headSha: string; checkRecipe?: string }> {
    const headSha = verifiedHead(run);
    const checkRecipe = await github.readFile({ repo: run.repo, ref: BASE_BRANCH, path: CHECK_RECIPE_PATH });
    return checkRecipe === undefined ? { headSha } : { headSha, checkRecipe };
  }

  /**
   * Why the factory must not merge `head` itself: it changes what Verify runs (the Check recipe, scripts, test config)
   * or deletes or skips tests. Decided here from the diff against the base, never in a Runner (ADR-0003, #18).
   */
  async function needsHumanMerge(repo: string, head: string): Promise<string[]> {
    const diff = await github.changedFiles({ repo, base: BASE_BRANCH, head });
    return humanMergeReasons(diff, targets.lookup(repo).humanMerge);
  }

  /** Labels a PR that will need a human merge as soon as Verify starts on it, so people see it early. */
  async function flagHumanMerge(run: RunRecord): Promise<void> {
    const pr = run.triggers.findLast((t) => t.pr !== undefined)?.pr;
    if (pr === undefined) return;
    if ((await needsHumanMerge(run.repo, verifiedHead(run))).length > 0) await github.labelPullRequest({ repo: run.repo, number: pr, label: HUMAN_MERGE_LABEL });
  }

  /** Verify checks the newest PR head its Triggers name. */
  function verifiedHead(run: RunRecord): string {
    const headSha = run.triggers.findLast((t) => t.headSha !== undefined)?.headSha;
    if (headSha === undefined) throw new Error(`Verify Run ${run.runId} names no PR head`);
    return headSha;
  }

  /** A Verify Run's result comes from the Runner, which ran the base-branch recipe with no agent present. */
  async function verifyFinished(run: RunRecord): Promise<void> {
    const headSha = verifiedHead(run);
    const result = await runner.fetchCheckResult(run.runId);
    await runner.terminate(run.runId);

    await github.postCheckRun({ repo: run.repo, headSha, name: VERIFY_CHECK_NAME, conclusion: result.conclusion, summary: result.summary });
    const turn = await laneTurnOf(run);
    if (turn) return laneVerifyFinished(run, turn, headSha, result);
    // A lane Verify whose turn is over has its outcome recorded: every turn's end comes after its Run's outcome. One
    // with none never held a turn (its Trigger was coalesced behind another Run, or it lost its turn before it was
    // marked with the Run, #34), so it is an ordinary Verify, whose review brings the PR back to the lane.
    if (run.triggers.some((t) => t.mergeLane) && (await ledger.getLedgerRecord(run.runId))?.outcome !== undefined) return laneVerifyRepeated(run, headSha, result);
    await recordOutcome(run, result.conclusion === "success" ? "verify-passed" : "verify-failed");
    if (result.conclusion === "failure") {
      const pr = run.triggers.findLast((t) => t.pr !== undefined)?.pr;
      await freeClaimAndSlot(run, {
        id: `${run.runId}:rework`,
        repo: run.repo,
        ticket: run.ticket,
        task: "rework",
        ...(pr === undefined ? {} : { pr }),
        ...prLink(run),
        headSha,
        reason: result.summary,
      });
    } else {
      // Handoff: only a PR head that passes Verify is worth an agent's review.
      const pr = run.triggers.findLast((t) => t.pr !== undefined)?.pr;
      await freeClaimAndSlot(
        run,
        pr === undefined ? undefined : { id: `${run.runId}:review`, repo: run.repo, ticket: run.ticket, task: "review", pr, headSha, ...prLink(run), ...laneRound(run) },
      );
    }
  }

  /** With no Check recipe on the base branch there is nothing to trust, so the gate fails without a Runner. */
  async function failVerifyClosed(run: RunRecord, headSha: string): Promise<void> {
    await github.postCheckRun({
      repo: run.repo,
      headSha,
      name: VERIFY_CHECK_NAME,
      conclusion: "failure",
      summary: `No Check recipe at ${CHECK_RECIPE_PATH} on ${BASE_BRANCH}, so Verify cannot pass.`,
    });
    await recordOutcome(run, "verify-failed");
    const turn = await laneTurnOf(run);
    if (turn) await ledger.endMergeTurn(run.repo, run.ticket, "leave", clock.now());
    await freeClaimAndSlot(run);
    if (turn) await advanceLane(run.repo);
  }

  /** Explore only reads and reports: it never pushes, opens PRs or closes the Ticket. */
  async function exploreFinished(run: RunRecord): Promise<void> {
    const report = await runner.fetchExploreReport(run.runId);
    await runner.terminate(run.runId);

    const escalate = report.next === "escalate";
    const body = escalate
      ? `Explore findings:\n\n${report.findings}\n\nHanding this Ticket to a human: ${report.reason}`
      : `Explore findings:\n\n${report.findings}`;
    await github.commentOnTicket({ repo: run.repo, ticket: run.ticket, body });
    if (escalate) await github.labelTicket({ repo: run.repo, ticket: run.ticket, label: ESCALATION_LABEL });

    await recordOutcome(run, escalate ? "escalated" : "handed-off");
    if (escalate) return freeClaimAndSlot(run);

    // Handoff (ADR-0002): an internal Trigger, not a label write. Its ID derives from the Run so it is raised once.
    // It carries explore's findings, so implement starts from what explore learned instead of rediscovering it.
    await freeClaimAndSlot(run, {
      id: `handoff:${run.runId}`,
      repo: run.repo,
      ticket: run.ticket,
      task: "implement",
      exploreFindings: report.findings.slice(0, MAX_COMMENT_CHARS),
    });
  }

  return {
    async poll() {
      const now = clock.now();
      const from = (await ledger.pollFrom()) ?? new Date(now.getTime() - POLL_OVERLAP_MS);
      // A backlog too long to read in one go comes back cut: complete only before `cutAt`. Events at or after it are
      // left for a later poll, which reads from there, so nothing past the cut is handled out of order (#44).
      const { events: listed, cutAt } = await github.listActivity(from);
      // Oldest first, so a poll that stops early has handled everything before where the next one starts.
      const events = listed.filter((e) => !cutAt || e.at < cutAt).sort((a, b) => a.at.getTime() - b.at.getTime());
      // Write access per repo and person, for this poll only, so a revocation applies from the next poll (#24).
      const access = new Map<string, Promise<boolean>>();
      const hasWriteAccess = (repo: string, user: string) => {
        const key = JSON.stringify([repo, user]);
        if (!access.has(key)) access.set(key, github.hasWriteAccess({ repo, user }));
        return access.get(key)!;
      };
      // New work this poll claims is queued, then admitted against the write budget in one pass at the end (ADR-0011).
      polling = true;
      let stoppedAt: { handled: number; at: Date } | undefined;
      let claimed = 0;
      try {
        for (const [handled, event] of events.entries()) {
          const trigger = toTrigger(event);
          if (!trigger) continue;
          // Polls overlap, so most events are read again. A Trigger the Ledger already holds was checked when it was
          // first claimed, and claiming it again would only drop it, so it costs no GitHub request.
          if (await ledger.hasTrigger(trigger.id)) continue;
          // Only people with write access may drive the factory (prompt-injection boundary).
          if (!(await hasWriteAccess(event.repo, actorOf(event)))) continue;
          if (claimed === MAX_CLAIMS_PER_POLL) {
            stoppedAt = { handled, at: event.at };
            break;
          }
          await claimAndStart(trigger, now);
          claimed++;
        }
      } finally {
        polling = false;
      }
      // The next poll starts at the first event this one didn't handle, or at the listing's cut, never later than the
      // overlap. Events sharing that timestamp that were handled are read again, and their Trigger IDs make that harmless.
      const overlap = new Date(now.getTime() - POLL_OVERLAP_MS);
      const next = stoppedAt?.at ?? (cutAt && cutAt < overlap ? cutAt : overlap);
      await ledger.advancePollFrom(next);
      const writeBudget = await restartHeldBack();
      const handled = stoppedAt?.handled ?? events.length;
      const caughtUp = stoppedAt === undefined && cutAt === undefined;
      return { from, events: events.length, handled, next, caughtUp, ...(cutAt ? { cutAt } : {}), ...(writeBudget ? { writeBudget } : {}) };
    },

    async runFinished({ runId }) {
      const run = await ledger.getRun(runId);
      if (!run) throw new Error(`unknown Run ${runId}`);
      await finishRun(run);
    },

    async runHeartbeat({ runId }) {
      await ledger.heartbeat(runId, clock.now());
    },

    async sweep() {
      const now = clock.now();
      const afterOutcome: FailedAfterOutcome[] = [];
      for (const { run, lastSeenAt } of await ledger.listRunning()) {
        if (now.getTime() - lastSeenAt.getTime() <= heartbeatTimeoutMs) continue;
        const after = await endUnfinished(run, "heartbeat-lost", now);
        if (after) afterOutcome.push({ ...after, by: "sweep" });
      }
      await repairMergeLanes(now);
      const writeBudget = await restartHeldBack();
      // A Run claimed by a core that crashed before asking for its slot waits in the queue (ADR-0016). With nothing
      // running, no Run's end would start it, so the sweep hands out free slots too.
      if (!writeBudget) await startQueued();
      const stranded = await findStranded(clock.now());
      return {
        queueAges: queueAges(await ledger.listQueued(), clock.now()),
        ...(writeBudget ? { writeBudget } : {}),
        ...(afterOutcome.length > 0 ? { afterOutcome } : {}),
        ...(stranded.length > 0 ? { stranded } : {}),
      };
    },

    async runFailed({ runId }) {
      const run = await ledger.getRun(runId);
      if (!run) throw new Error(`unknown Run ${runId}`);
      const after = await endUnfinished(run, "failed");
      return after ? { afterOutcome: { ...after, by: "runFailed" } } : {};
    },
  };

  /**
   * Tickets with no Run whose last outcome called for one (#38). A settled Ticket (merged, or waiting on a human) is
   * forgotten, and one with an entry in its repo's merge lane is the lane's to move. This only reports: whatever left the
   * Ticket so is a bug the factory has no recovery for, so a human looks.
   */
  async function findStranded(now: Date): Promise<StrandedTicket[]> {
    const stranded: StrandedTicket[] = [];
    const lanes = new Map<string, Promise<readonly LaneEntry[]>>();
    const inLane = async (repo: string, ticket: number) => {
      if (!lanes.has(repo)) lanes.set(repo, ledger.listMergeLane(repo));
      return (await lanes.get(repo)!).some((e) => e.entry.ticket === ticket);
    };
    for (const idle of await ledger.listIdleTickets()) {
      const outcome = (await ledger.getLedgerRecord(idle.runId))?.outcome;
      if (outcome !== undefined && SETTLED_OUTCOMES.has(outcome)) {
        await ledger.forgetIdleTicket(idle, idle.runId);
        continue;
      }
      const idleMs = now.getTime() - idle.since.getTime();
      if (idleMs < STRANDED_AFTER_MS) continue;
      // The lane owns a Ticket with an entry, whatever its state, and the sweep keeps lanes moving (repairMergeLanes).
      if (await inLane(idle.repo, idle.ticket)) continue;
      stranded.push({
        event: STRANDED_TICKET_EVENT,
        repo: idle.repo,
        ticket: idle.ticket,
        runId: idle.runId,
        ...(outcome === undefined ? {} : { outcome }),
        idleMinutes: Math.round(idleMs / 60_000),
      });
    }
    return stranded;
  }

  /**
   * Ends a Run that ended without finishing: the workflow's runFailed, or the sweep reclaiming a Run that stopped
   * heartbeating. A Run with no outcome yet is recorded as `outcome`, freed and retried (ADR-0012). One whose record
   * has a finished outcome did its work and failed after it, perhaps before raising its Handoff or moving the lane on,
   * so its end is run again; if that fails too, it is retried instead. Either way its Ticket has a Run to come (#34).
   */
  async function endUnfinished(run: RunRecord, outcome: "failed" | "heartbeat-lost", now = clock.now()): Promise<Omit<FailedAfterOutcome, "by"> | undefined> {
    await runner.terminate(run.runId);
    await recordOutcome(run, outcome, {}, now);
    const recorded = (await ledger.getLedgerRecord(run.runId))?.outcome;
    if (recorded === undefined || recorded === "failed" || recorded === "heartbeat-lost") {
      // No Handoff: a failed Run produced nothing to hand on. Triggers coalesced meanwhile get their follow-up;
      // without any, the Run is retried on its own Triggers (ADR-0012).
      await freeClaimAndRetry(run);
      return undefined;
    }
    const after = { event: RUN_FAILED_AFTER_OUTCOME_EVENT, runId: run.runId, repo: run.repo, ticket: run.ticket, task: run.task, outcome: recorded } as const;
    try {
      // Safe to repeat at every step (ADR-0014). The Runner's results outlive it, in the Run's artifacts.
      await finishRun(run);
      return { ...after, finished: true };
    } catch (err) {
      await freeClaimAndRetry(run, true);
      return { ...after, finished: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** A finished Run's end, by Task: its push, PR, check run, review or merge, its outcome, then its Handoff. */
  async function finishRun(run: RunRecord): Promise<void> {
    const runId = run.runId;
    if (run.task === "verify") return verifyFinished(run);
    if (run.task === "review") return reviewFinished(run);
    if (run.task === "explore") return exploreFinished(run);
    const branch = branchFor(run.ticket);

    const bundle = await runner.fetchCommits(runId);
    await runner.terminate(runId);

    // Writes happen here, outside the Runner, so no GitHub credential is reachable by agent code.
    const push = await github.pushBundle({ repo: run.repo, branch, bundle, fastForwardOnly: true });
    if (!push.accepted && push.reason !== "non-fast-forward") {
      // Refused for a reason a retry won't fix (branch protection, permissions): a human has to look. The bundle is
      // kept in the outcome, as for a Stale Run, so the work isn't lost.
      await handToHuman(
        run,
        `The factory's ${run.task} Run ${runId} couldn't push its work to \`${branch}\`: GitHub refused it (${push.reason}). ` +
          `Its commits are kept (${bundle.headSha}). Fix the cause, then apply a Task label such as \`agent:implement\` to try again.`,
      );
      await recordOutcome(run, "push-refused", { bundle });
      return freeClaimAndSlot(run);
    }
    if (!push.accepted) {
      // The branch moved while the Run worked: a Stale Run. Never force-push; keep the bundle instead.
      await recordOutcome(run, "stale", { bundle });
      // Handoff: rework from the new branch tip, with the stale Run's work available to it.
      await freeClaimAndSlot(run, {
        id: `stale-handoff:${runId}`,
        repo: run.repo,
        ticket: run.ticket,
        task: "rework",
        staleRun: { runId, bundle },
      });
      return;
    }

    // One branch and one PR per Ticket: later Runs (rework) add commits to the existing PR.
    const existing = await github.findPullRequest({ repo: run.repo, head: branch });
    const pr = existing ?? (await openDraftPullRequest(run, branch));

    await recordOutcome(run, existing ? "pr-updated" : "pr-opened", { prUrl: pr.url });
    // Handoff: every new PR head gets a Verify Run first; only a passing Verify hands off to review.
    // The ID is derived from the Run, so a repeated callback can't start a second one.
    await freeClaimAndSlot(run, {
      id: `${runId}:verify`,
      repo: run.repo,
      ticket: run.ticket,
      task: "verify",
      pr: pr.number,
      prUrl: pr.url,
      headSha: bundle.headSha,
      ...laneRound(run),
    });
  }

  /** Opens the Ticket's draft PR and posts its one status comment. */
  async function openDraftPullRequest(run: RunRecord, branch: string) {
    const pr = await github.openPullRequest({
      repo: run.repo,
      head: branch,
      base: BASE_BRANCH,
      title: `Ticket #${run.ticket}`,
      body: `Closes #${run.ticket}.\n\nOpened by factory Run ${run.runId} (${run.task}).`,
      draft: true,
    });
    await github.commentOnTicket({
      repo: run.repo,
      ticket: run.ticket,
      body: `The factory's ${run.task} Run opened a draft PR: ${pr.url}`,
    });
    return pr;
  }

  /** Review only judges and reports: it posts a PR review and its commits, if any, are never fetched or pushed. */
  async function reviewFinished(run: RunRecord): Promise<void> {
    const { pr, headSha } = reviewedHead(run);
    const report = await runner.fetchReview(run.runId);
    await runner.terminate(run.runId);

    const changes = report.verdict === "changes-requested";
    const findings = report.findings.map((f) => `- ${f}`).join("\n");
    const body = changes ? `The factory's review requested changes:\n\n${findings}` : `The factory's review passed.${findings ? `\n\n${findings}` : ""}`;
    await github.postPullRequestReview({ repo: run.repo, number: pr, headSha, verdict: report.verdict, body });

    // Handoff: changes-requested starts a rework Run that fixes only the named findings, on the same branch.
    const next: { outcome: RunOutcome; handoff?: Trigger; leftLane?: boolean } = changes
      ? { outcome: "changes-requested", handoff: { id: `${run.runId}:rework`, repo: run.repo, ticket: run.ticket, task: "rework", pr, headSha, reason: body, ...prLink(run) } }
      : await reviewPassed(run, pr, headSha);
    const fresh = await recordOutcome(run, next.outcome);
    await freeClaimAndSlot(run, next.handoff);
    await forgetIfSettledOnRepeat(run, next.outcome, fresh);
    if (next.outcome === "merge-queued" || next.outcome === "merged" || next.outcome === "checks-failed" || next.leftLane) await advanceLane(run.repo);
  }

  /**
   * The merge step, run here in the core with the factory's GitHub credentials, never in a Runner (ADR-0004, ADR-0008).
   * `headSha` has passed review, and Verify too: review Handoffs are only ever raised by a passing Verify of that exact
   * head, and no GitHub event can start a review. A PR that needs a human merge, or is on a repo that isn't Autonomous,
   * waits for a human. Every other PR joins its repo's merge lane. If the lane is free and main hasn't moved since
   * Verify, it merges at once; otherwise it waits its turn.
   */
  async function reviewPassed(run: RunRecord, pr: number, headSha: string): Promise<{ outcome: RunOutcome; handoff?: Trigger; leftLane?: boolean }> {
    const human = await handOffForHumanMerge(run, pr, headSha);
    // A PR back from a lane round that now needs a human merge gives up the place it kept (ADR-0010).
    if (human) return { ...human, leftLane: targets.lookup(run.repo).autonomous && (await ledger.leaveMergeLane(run.repo, run.ticket)) };

    const now = clock.now();
    // Back in its old place if it kept one while away in a lane round (ADR-0010); at the back otherwise.
    await ledger.enqueueMerge({ repo: run.repo, ticket: run.ticket, pr, headSha, ...prLink(run) }, now);
    // A repeated runFinished (ADR-0014) finds the turn it took the first time, marked with this Run, and carries on.
    const held = await ledger.mergeTurn(run.repo);
    const turn = held?.runId === run.runId ? held : await ledger.takeMergeTurn(run.repo, now);
    if (turn?.entry.ticket !== run.ticket) {
      // Another PR is first in line; it was waiting with no merge in progress (a crash), so give the turn back to the lane.
      if (turn) await ledger.endMergeTurn(run.repo, turn.entry.ticket, "stay", now);
      return { outcome: "merge-queued" };
    }
    // Marks the turn as this Run's, before any GitHub call can fail. If the Run never finishes, the sweep frees the
    // turn once the Run has an outcome (failed, or heartbeat-lost), as it does a lane Verify's.
    await ledger.setMergeTurnRun(run.repo, run.ticket, run.runId);
    const outcome = await fastForwardMain(run, pr, headSha);
    // Waiting for its independent checks, the PR keeps the turn, marked with this Run; the sweep looks again (ADR-0019).
    if (outcome !== "checks-pending") await ledger.endMergeTurn(run.repo, run.ticket, outcome === "base-moved" ? "stay" : "leave", clock.now());
    // main moved since Verify: the lane merges it in and verifies the result, so this Run's outcome is the queueing.
    return { outcome: outcome === "base-moved" ? "merge-queued" : outcome };
  }

  /** A PR the factory must not merge itself is marked ready for a human, with a comment saying why. */
  async function handOffForHumanMerge(run: RunRecord, pr: number, headSha: string): Promise<{ outcome: RunOutcome } | undefined> {
    // Recomputed here rather than trusting the label set at Verify time: a label is only a signal for humans.
    const reasons = await needsHumanMerge(run.repo, headSha);
    if (targets.lookup(run.repo).autonomous && reasons.length === 0) return undefined;
    if (reasons.length > 0) await github.labelPullRequest({ repo: run.repo, number: pr, label: HUMAN_MERGE_LABEL });
    await github.markPullRequestReady({ repo: run.repo, number: pr });
    const why =
      reasons.length > 0
        ? `It needs a human merge, because it may change what Verify checks:\n\n${reasons.map((r) => `- ${r}`).join("\n")}`
        : "This repo isn't Autonomous, so a human merges it.";
    await github.commentOnTicket({ repo: run.repo, ticket: run.ticket, body: `PR #${pr} is ready for review: review and Verify passed. ${why}` });
    return { outcome: "ready-for-review" };
  }

  /**
   * Fast-forwards main to `headSha`, a commit Verify passed, only if it sits on main's current tip, so main always
   * becomes exactly the tree Verify passed. "base-moved" if main moved since; the caller holds the lane's turn. On a
   * repo with required checks, the commit must have passed them too: "checks-pending" while they haven't reported, and
   * the caller keeps the turn; "checks-failed" once one failed, or none came within the repo's timeout from
   * `waitingSince`, and the PR went to a human (ADR-0019).
   */
  async function fastForwardMain(run: TicketRef, pr: number, headSha: string, waitingSince = clock.now()): Promise<MergeStep> {
    const { status } = await github.compareCommits({ repo: run.repo, base: BASE_BRANCH, head: headSha });
    if (status === "identical" || status === "behind") return "merged"; // already on main: a repeated callback
    if (status === "diverged") return "base-moved";
    const gate = await independentChecks(run.repo, headSha);
    if (gate.state === "pending") {
      const { requiredCheckTimeoutMs } = targets.lookup(run.repo);
      if (clock.now().getTime() - waitingSince.getTime() < requiredCheckTimeoutMs) return "checks-pending";
      const minutes = Math.round(requiredCheckTimeoutMs / 60_000);
      await refuseMerge(run, pr, `its required independent checks didn't pass on ${headSha} within ${minutes} minutes of review and Verify passing.`, gate.reasons);
      return "checks-failed";
    }
    if (gate.state === "failed") {
      await refuseMerge(run, pr, `a required independent check failed on ${headSha}, the commit review and Verify passed.`, gate.reasons);
      return "checks-failed";
    }

    // Out of draft first: once main holds the commit, GitHub marks the PR merged, and a merged PR stays a draft forever.
    await github.markPullRequestReady({ repo: run.repo, number: pr });
    // The ref update is a compare-and-swap on GitHub: if main moved since the comparison, it is rejected.
    const push = await github.fastForwardBranch({ repo: run.repo, branch: BASE_BRANCH, sha: headSha });
    if (!push.accepted && push.reason !== "non-fast-forward") {
      // Refused for a reason a retry won't fix (branch protection, permissions): Escalation, no rework and no retry.
      await github.labelPullRequest({ repo: run.repo, number: pr, label: HUMAN_MERGE_LABEL });
      await github.markPullRequestReady({ repo: run.repo, number: pr });
      await handToHuman(
        run,
        `The factory couldn't merge PR #${pr}: GitHub refused the fast-forward of \`${BASE_BRANCH}\` to ${headSha} (${push.reason}). ` +
          `Review and Verify passed, so the PR is ready for a human to merge.`,
      );
      return "merge-refused";
    }
    if (!push.accepted) return "base-moved";
    await github.commentOnTicket({
      repo: run.repo,
      ticket: run.ticket,
      body: `The factory merged PR #${pr} by fast-forwarding \`${BASE_BRANCH}\` to ${headSha}, the commit review and Verify passed.`,
    });
    return "merged";
  }

  /**
   * Where `sha` stands on its repo's required independent checks (ADR-0019), at one read per check. A check run counts
   * only from the App the registry names. They pass only if each one's newest run from that App concluded `success`.
   */
  async function independentChecks(repo: string, sha: string): Promise<{ state: "passed" } | { state: "pending" | "failed"; reasons: string[] }> {
    const failed: string[] = [];
    const pending: string[] = [];
    for (const check of targets.lookup(repo).requiredChecks) {
      const runs = (await github.listCheckRuns({ repo, sha, name: check.name })).filter((r) => r.name === check.name && r.app === check.app);
      const label = `\`${check.name}\` from ${check.app}`;
      if (runs.length === 0) pending.push(`${label} hasn't reported.`);
      for (const r of runs) {
        const link = r.url === undefined ? "" : ` (${r.url})`;
        if (r.status === "pending") pending.push(`${label} is still running${link}.`);
        else if (r.conclusion !== "success") failed.push(`${label} concluded \`${r.conclusion ?? "unknown"}\`${link}.`);
      }
    }
    if (failed.length > 0) return { state: "failed", reasons: failed };
    if (pending.length > 0) return { state: "pending", reasons: pending };
    return { state: "passed" };
  }

  /**
   * Escalation for a PR whose independent checks failed or never came, as for a refused fast-forward: Verify and the
   * checks disagree, or CI is down, and neither is an agent's to fix (ADR-0019).
   */
  async function refuseMerge(ticket: TicketRef, pr: number, why: string, reasons: readonly string[]): Promise<void> {
    await github.labelPullRequest({ repo: ticket.repo, number: pr, label: HUMAN_MERGE_LABEL });
    await github.markPullRequestReady({ repo: ticket.repo, number: pr });
    await handToHuman(
      ticket,
      `The factory didn't merge PR #${pr}: ${why}\n\n${reasons.map((r) => `- ${r}`).join("\n")}\n\n` +
        `The PR is ready for a human, labelled \`${HUMAN_MERGE_LABEL}\`.`,
    );
  }

  // --- the merge lane (ADR-0008) ---

  /** The turn `run` holds, if it is the lane's Verify Run for the PR whose merge is in progress. */
  async function laneTurnOf(run: RunRecord): Promise<MergeTurn | undefined> {
    if (run.task !== "verify" || !run.triggers.some((t) => t.mergeLane)) return undefined;
    const turn = await ledger.mergeTurn(run.repo);
    return turn?.runId === run.runId ? turn : undefined;
  }

  /**
   * The lane's Verify ran on the reviewed PR with main merged in. A pass fast-forwards main to it, with no second
   * review: review judged the PR's own change, and Verify has now tested it on today's main.
   */
  async function laneVerifyFinished(run: RunRecord, turn: MergeTurn, headSha: string, result: CheckResult): Promise<void> {
    const { pr } = turn.entry;
    if (result.conclusion === "failure") {
      await recordOutcome(run, "verify-failed");
      // A lane round: the PR keeps its place, away, while rework, Verify and review run outside the Run cap (ADR-0010).
      await ledger.endMergeTurn(run.repo, run.ticket, "away", clock.now());
      await freeClaimAndSlot(run, laneRework(run, pr, headSha, result));
      return advanceLane(run.repo);
    }
    // The merge of main changed the diff the human-merge rule judges, so it judges it again.
    const outcome = (await handOffForHumanMerge(run, pr, headSha))?.outcome ?? (await fastForwardMain(run, pr, headSha));
    const fresh = await recordOutcome(run, outcome);
    // main moved during Verify (a human merge): the PR stays first in line, and the lane merges main in again. Waiting
    // for its independent checks, it keeps the turn, marked with this Run, and the sweep looks again (ADR-0019).
    if (outcome !== "checks-pending") await ledger.endMergeTurn(run.repo, run.ticket, outcome === "base-moved" ? "stay" : "leave", clock.now());
    await freeClaimAndSlot(run);
    await forgetIfSettledOnRepeat(run, outcome, fresh);
    await advanceLane(run.repo);
  }

  /**
   * A repeated end (ADR-0014) that settled a PR its first pass left waiting on its independent checks: the Run's record,
   * and the idle record its release left, keep `checks-pending`, so the stranded-Ticket check would report a merged or
   * escalated Ticket. Forgetting the idle record is safe on any repeat that settled its Ticket (ADR-0017, ADR-0019).
   */
  async function forgetIfSettledOnRepeat(run: RunRecord, outcome: RunOutcome, fresh: boolean): Promise<void> {
    if (!fresh && SETTLED_OUTCOMES.has(outcome)) await ledger.forgetIdleTicket(run, run.runId);
  }

  /** The lane round a lane Verify that failed starts: rework, then Verify and review again (ADR-0010). */
  function laneRework(run: RunRecord, pr: number, headSha: string, result: CheckResult): Trigger {
    return {
      id: `${run.runId}:rework`,
      repo: run.repo,
      ticket: run.ticket,
      task: "rework",
      pr,
      headSha,
      ...prLink(run),
      reason: `Verify failed on PR #${pr} once \`${BASE_BRANCH}\` was merged into it (${headSha}), though it passed on its own. Fix the PR so it works with \`${BASE_BRANCH}\`.\n\n${result.summary}`,
      laneRun: true,
    };
  }

  /**
   * A lane Verify's end reported again after its turn ended: a runFinished the workflow repeated (ADR-0014), or one
   * after the sweep reclaimed the Run. Its turn's end already settled the merge or the lane round, so this is never an
   * ordinary Verify's end, which would hand a merged PR to review. What a repeat can have left undone is redone, each
   * step safe to repeat: a failure's rework Handoff (its ID makes it once), freeing the Run, and moving the lane on.
   */
  async function laneVerifyRepeated(run: RunRecord, headSha: string, result: CheckResult): Promise<void> {
    const failed = (await ledger.getLedgerRecord(run.runId))?.outcome === "verify-failed";
    const pr = run.triggers.findLast((t) => t.pr !== undefined)?.pr;
    await freeClaimAndSlot(run, failed && pr !== undefined ? laneRework(run, pr, headSha, result) : undefined);
    await advanceLane(run.repo);
  }

  /**
   * Frees the Claim and slot of a Run that ended without finishing (failed, or heartbeat-lost), and retries it.
   * A lane Verify Run gives up the turn but keeps its place, so the lane tries it again; the lane's Run cap stops a Run
   * that keeps failing (ADR-0010). Any other Run is retried on its own Triggers, unless newer Triggers were coalesced
   * meanwhile: their follow-up Run acts on what was asked since (ADR-0012). `always` retries a Run whose record says it
   * finished, and a lane Verify whose turn is over, too: one whose end failed even when run again (#34).
   */
  async function freeClaimAndRetry(run: RunRecord, always = false): Promise<void> {
    const turn = await laneTurnOf(run);
    if (turn) await ledger.endMergeTurn(run.repo, run.ticket, "stay", clock.now());
    await freeClaimAndSlot(run, undefined, turn ? undefined : always ? retryTrigger(run) : await retryFor(run));
    if (turn) await advanceLane(run.repo);
  }

  /**
   * The Trigger that retries `run`, if it is to be retried: its Ledger record says it failed or was lost (so a failure
   * reported after the Run finished retries nothing), and it isn't the merge lane's Verify, which the lane retries.
   * The ID derives from the Run, so however often its end is reported, it is retried once.
   */
  async function retryFor(run: RunRecord): Promise<Trigger | undefined> {
    if (run.triggers.some((t) => t.mergeLane)) return undefined;
    const outcome = (await ledger.getLedgerRecord(run.runId))?.outcome;
    if (outcome !== "failed" && outcome !== "heartbeat-lost") return undefined;
    return retryTrigger(run);
  }

  /**
   * Starts the next merge in `repo`'s lane, if none is in progress. The PR first in line gets main merged into its
   * branch by GitHub (no Runner), then one Verify Run on the result; its Verify, when it passes, fast-forwards main.
   * A PR whose merge conflicts keeps its place, away, while a rework Run resolves it and Verify and review run again;
   * but if an older PR that changes the same files is already away, it waits for that one first, so PRs that conflict
   * with each other rework one at a time, oldest first (ADR-0010). A PR whose branch moved after review leaves the
   * lane, to Verify and review of the new head.
   */
  async function advanceLane(repo: string): Promise<void> {
    for (;;) {
      const now = clock.now();
      const turn = await ledger.takeMergeTurn(repo, now);
      if (!turn) return;
      const { entry } = turn;
      const leave = () => ledger.endMergeTurn(repo, entry.ticket, "leave", clock.now());
      const branch = branchFor(entry.ticket);

      // Closed, or merged by a human, while it waited.
      const open = await github.findPullRequest({ repo, head: branch });
      if (open?.number !== entry.pr) {
        await leave();
        continue;
      }
      const cmp = await github.compareCommits({ repo, base: BASE_BRANCH, head: entry.headSha });
      if (cmp.status === "identical" || cmp.status === "behind") {
        await leave(); // already on main
        continue;
      }

      let headSha = entry.headSha;
      if (cmp.status === "diverged") {
        const merge = await github.mergeBaseIntoBranch({ repo, branch, base: BASE_BRANCH });
        if (merge.status === "conflict") {
          if (await overlapsOlderAway(entry)) {
            // It likely conflicts with that PR too: resolving now would mean resolving again once that one merges.
            await ledger.endMergeTurn(repo, entry.ticket, "waiting", now);
            continue;
          }
          await ledger.endMergeTurn(repo, entry.ticket, "away", now);
          await claimAndStart(conflictRework(entry, cmp.baseSha), now);
          continue;
        }
        if (merge.status === "up-to-date" || merge.parents[0] !== entry.headSha) {
          // The branch has commits review never saw: they get Verify and review before the PR comes back to the lane.
          const tip = merge.status === "merged" ? merge.sha : (await github.compareCommits({ repo, base: branch, head: entry.headSha })).baseSha;
          await leave();
          await claimAndStart(
            { id: `lane-moved:${entry.pr}:${tip}`, repo, ticket: entry.ticket, task: "verify", pr: entry.pr, headSha: tip, ...entryLink(entry) },
            now,
          );
          continue;
        }
        headSha = merge.sha;
        await ledger.enqueueMerge({ ...entry, headSha }, now); // in place: a retry merges from here
      }

      const claim = await ledger.claim(
        {
          id: `lane-verify:${entry.pr}:${headSha}:${turn.id}`,
          repo,
          ticket: entry.ticket,
          task: "verify",
          pr: entry.pr,
          headSha,
          ...entryLink(entry),
          mergeLane: true,
          laneRun: true,
        },
        now,
      );
      if (claim.outcome !== "claimed") {
        // The Ticket has a Run in progress (e.g. rework a PR comment asked for). Its Verify Trigger waits behind that
        // Run, and becomes an ordinary Verify and review, which bring the PR back to the lane.
        await ledger.endMergeTurn(repo, entry.ticket, claim.outcome === "coalesced" ? "leave" : "stay", now);
        continue;
      }
      if (overCap(claim.run)) {
        await startRun(claim.run); // escalates
        await leave();
        continue;
      }
      // The Run is queued from its Claim, so if this fails, or the core crashes, it still starts as slots free up: as an
      // ordinary Verify, since the turn isn't marked with it (#34, ADR-0016). The sweep frees the turn.
      await ledger.setMergeTurnRun(repo, entry.ticket, claim.run.runId);
      await startRun(claim.run); // may wait for a slot; the turn waits with it
      return;
    }
  }

  /**
   * Whether a PR older in `entry`'s lane is away in a lane round and changes a file `entry`'s PR changes too, so the
   * two likely conflict once it merges (ADR-0010). A file list GitHub cut short counts as overlapping.
   */
  async function overlapsOlderAway(entry: MergeLaneEntry): Promise<boolean> {
    const lane = await ledger.listMergeLane(entry.repo);
    const i = lane.findIndex((e) => e.entry.ticket === entry.ticket);
    const away = lane.slice(0, i < 0 ? lane.length : i).filter((e) => e.state === "away");
    if (away.length === 0) return false;
    const paths = async (head: string) => {
      const diff = await github.changedFiles({ repo: entry.repo, base: BASE_BRANCH, head });
      return diff.complete ? new Set(diff.files.flatMap((f) => (f.previousPath === undefined ? [f.path] : [f.path, f.previousPath]))) : undefined;
    };
    const mine = await paths(entry.headSha);
    for (const other of away) {
      const theirs = await paths(other.entry.headSha);
      if (!mine || !theirs || [...mine].some((p) => theirs.has(p))) return true;
    }
    return false;
  }

  /** Merging main into the PR conflicts: a rework Run resolves it, and Verify and review run again on the result. */
  function conflictRework(entry: MergeLaneEntry, tip: string): Trigger {
    const reason =
      `\`${BASE_BRANCH}\` moved to ${tip} after Verify and review passed on ${entry.headSha}, and merging it into ${branchFor(entry.ticket)} conflicts. ` +
      `Bring ${branchFor(entry.ticket)} up to date by merging ${tip} into it and resolving the conflicts, without rewriting the branch's history. ` +
      `Verify and review run again on the result.`;
    return {
      id: `lane-conflict:${entry.pr}:${entry.headSha}:${tip}`,
      repo: entry.repo,
      ticket: entry.ticket,
      task: "rework",
      pr: entry.pr,
      headSha: entry.headSha,
      reason,
      baseMoved: { base: BASE_BRANCH, tip },
      ...entryLink(entry),
      laneRun: true,
    };
  }

  /**
   * Keeps lanes moving after a crash: frees a turn whose Verify Run already has an outcome, or that never got a Run,
   * keeping the PR first in line; drops a PR whose lane round ended without bringing it back; then starts the next
   * merge in every lane with none in progress.
   */
  async function repairMergeLanes(now: Date): Promise<void> {
    let busy: Set<string> | undefined; // Tickets with a Run running or queued, read only if a lane has a PR away
    for (const repo of await ledger.listMergeLanes()) {
      const turn = await ledger.mergeTurn(repo);
      if (turn) {
        const record = turn.runId === undefined ? undefined : await ledger.getLedgerRecord(turn.runId);
        if (record?.outcome === "checks-pending") await recheckIndependentChecks(turn, record);
        else {
          const stuck = turn.runId === undefined ? now.getTime() - turn.since.getTime() > MERGE_TURN_TIMEOUT_MS : record?.outcome !== undefined;
          if (stuck) await ledger.endMergeTurn(repo, turn.entry.ticket, "stay", now);
        }
      }
      // A PR away in a lane round whose Ticket has no Run left in flight isn't coming back (its Run failed, say, and
      // nothing followed). It gives up its place, so PRs waiting behind it can move (ADR-0010).
      for (const { entry, state, since } of await ledger.listMergeLane(repo)) {
        if (state !== "away" || now.getTime() - since.getTime() <= MERGE_TURN_TIMEOUT_MS) continue;
        busy ??= new Set([...(await ledger.listRunning()).map((r) => r.run), ...(await ledger.listQueued())].map(ticketKey));
        if (!busy.has(ticketKey(entry))) await ledger.leaveMergeLane(repo, entry.ticket);
      }
      await advanceLane(repo);
    }
  }

  /**
   * A turn held by a PR waiting for its independent checks, after review and Verify passed (ADR-0019). The Run that
   * found them pending has ended, and its outcome stays `checks-pending`. Each sweep looks again, starting no Run: it
   * merges once they pass, and hands the PR to a human once one fails or the repo's timeout passes. The Ticket's idle
   * record names that Run, so a Ticket settled here is forgotten before its turn ends: a crash in between leaves the
   * turn held, and the next sweep finds the merge done, or escalates again.
   */
  async function recheckIndependentChecks(turn: MergeTurn, record: LedgerRecord): Promise<void> {
    const { repo, ticket, pr, headSha } = turn.entry;
    // Closed, or merged by a human, while it waited.
    if ((await github.findPullRequest({ repo, head: branchFor(ticket) }))?.number !== pr) {
      await ledger.forgetIdleTicket(turn.entry, record.runId);
      return ledger.endMergeTurn(repo, ticket, "leave", clock.now());
    }
    const outcome = await fastForwardMain(turn.entry, pr, headSha, record.finishedAt ?? turn.since);
    if (outcome === "checks-pending") return;
    // main moved while it waited: the PR stays first in line, and the lane merges main in and verifies it again.
    if (outcome !== "base-moved") await ledger.forgetIdleTicket(turn.entry, record.runId);
    await ledger.endMergeTurn(repo, ticket, outcome === "base-moved" ? "stay" : "leave", clock.now());
  }

  /**
   * Ends a Run's hold on its Ticket and slot, then hands the slot on: queued Runs first, then the follow-up,
   * then any Handoff. Triggers coalesced during the Run go first, so they reach a Run that acts on them
   * (a Verify Run has no agent); if the follow-up takes the Claim, the Handoff Trigger is coalesced behind it.
   *
   * The next Runs are claimed before the slot is freed (ADR-0016). The slot is how the sweep finds a Run, so a core
   * that crashes before they are claimed leaves this Run for the sweep to end again, and every step is safe to repeat.
   * Once claimed they are queued, so a crash after that leaves them for the next startQueued.
   */
  async function freeClaimAndSlot(run: RunRecord, handoff?: Trigger, retry?: Trigger): Promise<void> {
    const now = clock.now();
    await ledger.release(run.runId, now);
    const followUp = await ledger.claimFollowUp({ repo: run.repo, ticket: run.ticket }, now);
    // A follow-up acts on Triggers newer than the ended Run's, so retrying those would only redo stale work.
    const nextTrigger = handoff ?? (followUp ? undefined : retry);
    const claim = nextTrigger ? await ledger.claim(nextTrigger, now) : undefined;
    const next = claim?.outcome === "claimed" ? claim.run : undefined;
    await ledger.releaseSlot(run.runId);
    // The Ticket is under way while its Handoff or retry waits to start, so admission counts the writes it still
    // needs: once, as the Run that ended had them (ADR-0011, ADR-0012). The Runs just claimed start after the queue.
    const pending = handoff ?? retry;
    await startQueued(pending ? writesToMerge({ task: pending.task, triggers: [pending] }) : 0, [followUp?.runId, next?.runId]);
    if (followUp) await startRun(followUp);
    if (next) await startRun(next);
  }

  /**
   * Starts a Claimed Run if it gets a concurrency slot; otherwise it stays queued in the Ledger.
   * Every path to a Run passes here, so the Run-count cap covers observed Triggers, follow-ups and Handoffs alike.
   */
  async function startRun(run: RunRecord): Promise<void> {
    if (escalates(run)) return escalate(run, overCap(run) ? "run-cap" : "failures");
    if (isNewWork(run) && hourlyWriteBudget !== undefined) {
      // With a write budget, new work always goes through the queue, where startQueued admits it against the budget
      // in stage order (ADR-0011). A poll queues all its new Runs first and admits them in one pass at its end.
      await ledger.enqueue(run.runId, clock.now());
      if (!polling) await startQueued();
      return;
    }
    // The Run is queued from its Claim, so if this fails, it starts as slots free up (#34, ADR-0016).
    if ((await acquireSlot(run)) !== "acquired") return;
    await startRunner(run);
  }

  /** Whether `run` must escalate instead of starting: over a Run cap, or out of retries (ADR-0010, ADR-0012). */
  function escalates(run: RunRecord): boolean {
    return overCap(run) || retryNumber(run) > maxRunRetries;
  }

  /**
   * The write budget as admission sees it (ADR-0011): the last hour's writes now and at the horizon, and the writes
   * every Ticket under way still needs to merge, from its Runs running or queued and its PR waiting in a merge lane.
   * New work still queued has none reserved: it isn't under way until admitted.
   */
  async function writeBudgetView(queued?: readonly RunRecord[]): Promise<WriteBudgetView> {
    const now = clock.now();
    const state = await ledger.writeBudget();
    const needs = new Map<string, number>();
    const need = (t: TicketRef, writes: number) => needs.set(ticketKey(t), Math.max(needs.get(ticketKey(t)) ?? 0, writes));
    for (const { run } of await ledger.listRunning()) need(run, writesToMerge(run));
    for (const run of queued ?? (await ledger.listQueued())) if (!isNewWork(run)) need(run, writesToMerge(run));
    for (const repo of await ledger.listMergeLanes()) {
      // An entry away in a lane round is counted by its rework's Runs.
      for (const { entry, state: lane } of await ledger.listMergeLane(repo)) if (lane !== "away") need(entry, WRITES_TO_MERGE["lane-wait"]);
    }
    return {
      hourlyBudget: hourlyWriteBudget ?? Infinity,
      usedLastHour: writesInLastHour(state, now),
      usedAtHorizon: writesInLastHour(state, new Date(now.getTime() + admissionHorizonMs)),
      reserved: [...needs.values()].reduce((a, b) => a + b, 0),
    };
  }

  /**
   * With admission on, gives slots to queued Runs the budget held back once it has room again, and reports the
   * budget. Polls and sweeps call it, since a factory with nothing running has no Run ending to call startQueued.
   */
  async function restartHeldBack(): Promise<WriteBudgetReport | undefined> {
    if (hourlyWriteBudget === undefined) return undefined;
    await startQueued();
    const view = await writeBudgetView();
    return {
      ...view,
      remaining: view.hourlyBudget - view.usedLastHour,
      admitting: admitsNewWork(view, WRITES_TO_MERGE.implement),
      newWorkQueued: (await ledger.listQueued()).filter(isNewWork).length,
    };
  }

  /**
   * A slot under the global cap and the Run's repo's share of it. A repo's share is ceil(concurrencyShare x the global
   * cap) slots, so every registered repo gets at least one; the Ledger enforces both in one atomic write.
   */
  function acquireSlot(run: RunRecord) {
    const repoCap = Math.ceil(targets.lookup(run.repo).concurrencyShare * maxConcurrentRuns);
    return ledger.acquireSlot(run.runId, maxConcurrentRuns, clock.now(), repoCap);
  }

  /** Starts the Runner for a Run that holds a slot. Verify reads its inputs now, from the base branch. */
  async function startRunner(run: RunRecord): Promise<void> {
    let verify = {};
    if (run.task === "verify") {
      await flagHumanMerge(run);
      const inputs = await verifyInputs(run);
      if (!inputs.checkRecipe) return failVerifyClosed(run, inputs.headSha);
      verify = inputs;
    }
    await runner.start({
      runId: run.runId,
      repo: run.repo,
      ticket: run.ticket,
      task: run.task,
      branch: branchFor(run.ticket),
      triggers: run.triggers,
      ...verify,
      ...(run.task === "review" ? reviewInputs(run) : {}),
      ...(run.task === "verify" ? {} : { model: targets.lookup(run.repo).models[run.task], ...(await ticketContentOf(run)) }),
    });
  }

  /** The Ticket as its author wrote it, for an agent Run: the Runner can't read GitHub itself. */
  async function ticketContentOf(run: RunRecord): Promise<{ ticketContent?: TicketContent }> {
    const content = await github.readTicket({ repo: run.repo, ticket: run.ticket });
    return content ? { ticketContent: content } : {};
  }

  /**
   * Review judges the newest PR head it was asked about. The repo's guidance isn't read here: the Runner reads it from
   * the base branch as seeded, so the PR under review can't steer its own review (#13).
   */
  function reviewInputs(run: RunRecord): { headSha: string } {
    return { headSha: reviewedHead(run).headSha };
  }

  /** Whether `run` is over its cap: the merge lane's for a Run the lane caused, the Ticket's for any other (ADR-0010). */
  function overCap(run: RunRecord): boolean {
    return run.laneRunNumber === undefined ? run.runNumber > maxRunsPerTicket : run.laneRunNumber > maxLaneRunsPerTicket;
  }

  /**
   * Escalation: the Run over a cap never starts; the Ticket is labelled for a human with one comment saying why. A
   * PR it had in the merge lane gives up its place there, so the PRs behind it move. The cap is the Ticket's Run
   * count, the merge lane's, or, for `failures`, the retries of a Run that keeps failing (ADR-0012).
   */
  async function escalate(run: RunRecord, cause: "run-cap" | "failures"): Promise<void> {
    await recordOutcome(run, "escalated");
    await ledger.release(run.runId, clock.now());
    if (targets.lookup(run.repo).autonomous && (await ledger.leaveMergeLane(run.repo, run.ticket))) await advanceLane(run.repo);
    await tellHuman(run, cause);
    // Last: the Run is queued from its Claim, and a queued Run that must escalate is escalated by startQueued, so a
    // core that crashes before here still tells a human (ADR-0016). A repeat may comment twice, never not at all.
    await ledger.releaseSlot(run.runId);
  }

  /** The Escalation's label and comment: once per Ticket for a Run cap, and for the Run that ran out of retries. */
  async function tellHuman(run: RunRecord, cause: "run-cap" | "failures"): Promise<void> {
    if (cause === "failures") {
      // Its ID derives from the last failed Run, so this Run is claimed, and escalates, once.
      const tries = retryNumber(run);
      return handToHuman(
        run,
        `The factory's ${run.task} Run failed ${tries} ${tries === 1 ? "time" : "times"} in a row, ending without finishing each time ` +
          `(its Runner or a workflow step failed, or it stopped heartbeating), so the factory stopped working on this Ticket ` +
          `and labelled it \`${ESCALATION_LABEL}\`. The Runs' logs say why. ` +
          `To try again, apply a Task label such as \`agent:implement\`, which also resets the Run count.`,
      );
    }
    // Only the first Run over the cap escalates out loud; later Triggers (e.g. PR comments, which don't reset the count)
    // are recorded and dropped, so the Ticket gets one label and one comment.
    const lane = run.laneRunNumber !== undefined;
    if ((lane ? run.laneRunNumber : run.runNumber) !== (lane ? maxLaneRunsPerTicket : maxRunsPerTicket) + 1) return;
    const cap = lane
      ? `${maxLaneRunsPerTicket} Runs in the merge lane, its cap per Ticket for merging \`${BASE_BRANCH}\` in and resolving conflicts,`
      : `${maxRunsPerTicket} Runs, its cap per Ticket,`;
    await handToHuman(
      run,
      `The factory stopped working on this Ticket after ${cap} ` +
        `instead of starting a ${run.task} Run, and labelled it \`${ESCALATION_LABEL}\`. ` +
        `Comments alone won't restart it. To bring it back, apply a Task label such as \`agent:implement\`, which also resets the Run count.`,
    );
  }

  /** Escalation: the Ticket is labelled for a human, with one comment saying why. */
  async function handToHuman(ticket: TicketRef, body: string): Promise<void> {
    await github.labelTicket({ repo: ticket.repo, ticket: ticket.ticket, label: ESCALATION_LABEL });
    await github.commentOnTicket({ repo: ticket.repo, ticket: ticket.ticket, body });
  }

  /**
   * Gives freed slots to queued Runs in `queueOrder`: by default the Run furthest along its Ticket first (ADR-0009). A
   * Run whose repo is at its share stays queued and is skipped, so one busy repo can't hold up another repo's queued Runs.
   * With a write budget, new work (explore, implement) is skipped too while the budget can't carry it (ADR-0011).
   * `pendingWrites` are writes a Ticket not yet in the Ledger's view still needs: one whose Handoff is about to start.
   * Runs in `later` are left for the caller to start: the follow-up and Handoff of the Run whose slot was just freed.
   * A queued Run that must escalate is escalated: its core crashed between its Claim and its start (ADR-0016).
   */
  async function startQueued(pendingWrites = 0, later: readonly (string | undefined)[] = []): Promise<void> {
    let budget: { view: WriteBudgetView; admitted: number } | undefined; // read once, when new work first comes up
    const queued = (await ledger.listQueued()).filter((run) => !later.includes(run.runId));
    for (const run of orderQueue(queued, queueOrder)) {
      // Claimed by a core that crashed before it could escalate the Run (ADR-0016).
      if (escalates(run)) {
        await startRun(run);
        continue;
      }
      const gated = isNewWork(run) && hourlyWriteBudget !== undefined;
      if (gated) {
        budget ??= { view: await writeBudgetView(queued), admitted: pendingWrites };
        if (!admitsNewWork({ ...budget.view, reserved: budget.view.reserved + budget.admitted }, writesToMerge(run))) continue;
      }
      const slot = await acquireSlot(run);
      if (slot === "queued") return; // full again
      if (slot !== "acquired") continue;
      if (gated && budget) budget.admitted += writesToMerge(run); // under way now: later admissions count its writes
      await startRunner(run);
    }
  }
}

/** The newest PR link a Run's Triggers carry, if any. */
function prUrlOf(run: RunRecord): string | undefined {
  return run.triggers.findLast((t) => t.prUrl !== undefined)?.prUrl;
}

/** Carries a Run's PR link on to the Handoff it raises. */
function prLink(run: RunRecord): { prUrl?: string } {
  const prUrl = prUrlOf(run);
  return prUrl === undefined ? {} : { prUrl };
}

function entryLink(entry: MergeLaneEntry): { prUrl?: string } {
  return entry.prUrl === undefined ? {} : { prUrl: entry.prUrl };
}

/**
 * Carries a lane round on to the next Run (ADR-0010): the rework the lane started hands off to a Verify, and that
 * Verify to a review, outside the Ticket's Run cap. Any other Handoff counts toward it as usual.
 */
function laneRound(run: RunRecord): { laneRun?: true } {
  return run.laneRunNumber !== undefined && (run.task === "rework" || run.task === "verify") ? { laneRun: true } : {};
}

/**
 * A new Ticket's first Run: what the write budget holds back while it is short (ADR-0011). A retry isn't: its Ticket
 * was admitted already, and the retry takes over the writes the failed Run had reserved (ADR-0012).
 */
function isNewWork(run: RunRecord): boolean {
  return (run.task === "explore" || run.task === "implement") && retryNumber(run) === 0;
}

/** Which retry of a failed Run `run` is, from 1, or 0 if it isn't one: a Run with any fresh Trigger acts on new intent. */
function retryNumber(run: Pick<RunRecord, "triggers">): number {
  return run.triggers.every((t) => t.retry !== undefined) ? Math.max(...run.triggers.map((t) => t.retry!)) : 0;
}

/**
 * The Trigger that retries `run` (ADR-0012): one Trigger carrying what its Triggers asked for (where two say the same
 * thing, the newer wins), for the same Task, numbered one past `run`'s own retry. It never resets the Run count, and
 * counts toward the merge lane's Run cap only if `run` did.
 */
function retryTrigger(run: RunRecord): Trigger {
  const asked: Partial<Record<keyof Trigger, unknown>> = Object.assign({}, ...run.triggers);
  delete asked.resetsRunCount;
  delete asked.mergeLane;
  delete asked.laneRun;
  return {
    ...(asked as Omit<Trigger, "id">),
    id: `retry:${run.runId}`,
    repo: run.repo,
    ticket: run.ticket,
    task: run.task,
    retry: retryNumber(run) + 1,
    ...(run.laneRunNumber === undefined ? {} : { laneRun: true }),
  };
}

function ticketKey(t: TicketRef): string {
  return `${t.repo}#${t.ticket}`;
}

/** The PR and head a review Run judges: the newest its Triggers name. */
function reviewedHead(run: RunRecord): { pr: number; headSha: string } {
  const trigger = run.triggers.findLast((t) => t.pr !== undefined && t.headSha !== undefined);
  if (trigger?.pr === undefined || trigger.headSha === undefined) throw new Error(`review Run ${run.runId} names no PR head`);
  return { pr: trigger.pr, headSha: trigger.headSha };
}

/** Only a Task label is a Trigger. It is a collaborator's intent, so it resets the Run count. Comments start nothing. */
function toTrigger(event: GitHubEvent): Trigger | undefined {
  switch (event.kind) {
    case "commented":
      return undefined; // comments on a Ticket never start a Run
    case "opened":
      // Filed with a Task label already on it: someone has decided the Task, and the label's own event starts it.
      // Exploring too would queue a second Run that ignores what explore concludes.
      if (event.labels?.some((l) => Object.hasOwn(TASK_LABELS, l))) return undefined;
      return { id: event.id, repo: event.repo, ticket: event.ticket, task: "explore" };
    case "labeled": {
      // A Task label is a collaborator's intent, so it resets the Run count (how an escalated Ticket comes back).
      const task = Object.hasOwn(TASK_LABELS, event.label) ? TASK_LABELS[event.label] : undefined;
      return task && { id: event.id, repo: event.repo, ticket: event.ticket, task, resetsRunCount: true };
    }
    case "pr-commented": {
      // A PR comment asks for rework but does not reset the Run count.
      const ticket = ticketForBranch(event.head);
      if (ticket === undefined) return undefined;
      return { id: event.id, repo: event.repo, ticket, task: "rework", comment: { author: event.actor, body: event.body.slice(0, MAX_COMMENT_CHARS) } };
    }
  }
}

function actorOf(event: GitHubEvent): string {
  return event.kind === "opened" ? event.author : event.actor;
}

/** The Ticket a factory branch belongs to, or undefined for branches the factory doesn't own. */
function ticketForBranch(branch: string): number | undefined {
  const match = /^agent\/(\d+)$/.exec(branch);
  return match ? Number(match[1]) : undefined;
}

function branchFor(ticket: number): string {
  return `agent/${ticket}`;
}
