// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Ports: the only ways the factory core touches the outside world.
// Adapters (GitHub App, Lambda MicroVM, DynamoDB) and in-memory fakes implement these.
import type { ModelId } from "./target-repos.js";

/** Identifies a Ticket in a Target repo. */
export interface TicketRef {
  readonly repo: string; // "owner/name"
  readonly ticket: number;
}

/** A kind of work the factory knows how to do. */
export type Task = "explore" | "implement" | "verify" | "review" | "rework";

/** GitHub activity the poller observes. `id` is the source event's ID, which identifies the Trigger. */
export interface LabeledEvent extends TicketRef {
  readonly kind: "labeled";
  readonly id: string;
  readonly label: string;
  readonly actor: string;
  readonly at: Date;
}

/** A comment on a Ticket. Comments alone never start a Run. */
export interface CommentedEvent extends TicketRef {
  readonly kind: "commented";
  readonly id: string;
  readonly actor: string;
  readonly at: Date;
}

/** A Ticket was filed. */
export interface TicketOpenedEvent extends TicketRef {
  readonly kind: "opened";
  readonly id: string;
  readonly author: string;
  readonly at: Date;
  /** The Ticket's labels when the factory saw it. A Task label among them has its own labeled event, which decides the Task. */
  readonly labels?: readonly string[];
}

/** A comment on a pull request. `head` is the PR's head branch, which is how factory PRs map to Tickets. */
export interface PullRequestCommentEvent {
  readonly kind: "pr-commented";
  readonly id: string;
  readonly repo: string;
  readonly pr: number;
  readonly head: string;
  readonly actor: string;
  /** The comment's text, which a rework Run is asked to act on. */
  readonly body: string;
  readonly at: Date;
}

export type GitHubEvent = LabeledEvent | CommentedEvent | TicketOpenedEvent | PullRequestCommentEvent;

/** An event that asks the factory to start a Run of a Task for a Ticket. */
export interface Trigger extends TicketRef {
  readonly id: string; // source event ID, or a Handoff ID derived from the Run that raised it
  readonly task: Task;
  /** The PR a Handoff concerns, and the commit it is about (Verify, review, rework). */
  readonly pr?: number;
  readonly headSha?: string;
  /** Why the Handoff was raised, for the next Run to act on (a failing Verify's summary, or review findings). */
  readonly reason?: string;
  /**
   * Set on Triggers from a collaborator's label: the Ledger starts the Ticket's Run count over when it first sees one,
   * which is how a label brings an escalated Ticket back.
   */
  readonly resetsRunCount?: boolean;
  /** Set on the Handoff a Stale Run raises: the stale Run's kept work, for the follow-up Run to build on. */
  readonly staleRun?: { readonly runId: string; readonly bundle: Bundle };
  /**
   * Set on the rework Handoff raised when a PR couldn't be fast-forwarded onto its base because the base moved:
   * the rework Run brings the branch up to date with `base` (merging it in, never rewriting the branch), and the
   * result goes through Verify again. `tip` is the base's tip when the factory looked.
   */
  readonly baseMoved?: { readonly base: string; readonly tip: string };
  /** The URL of the PR `pr` names, as GitHub gave it to the factory, so every Run about a PR can link it in the Ledger. */
  readonly prUrl?: string;
  /**
   * Set on the Verify Trigger the merge lane raises (ADR-0008): `headSha` is the reviewed PR with main merged in, and
   * a pass fast-forwards main to it, with no second review.
   */
  readonly mergeLane?: true;
  /**
   * Set on Triggers for Runs the merge lane causes (ADR-0010): its Verify, the rework it starts after a conflict or a
   * failed lane Verify, and the Verify and review that follow that rework. A Run whose every Trigger has it counts
   * toward the Ticket's lane Run count instead of its Run count.
   */
  readonly laneRun?: true;
  /** Set on a Trigger from a collaborator's PR comment: what they asked for, for the rework Run to act on. */
  readonly comment?: { readonly author: string; readonly body: string };
  /** Set on the implement Handoff an explore Run raises: what explore found, for the implement Run to start from. */
  readonly exploreFindings?: string;
  /**
   * Set on the Trigger the factory raises to retry a Run that ended failed or heartbeat-lost (ADR-0012): which retry
   * it is, from 1. It carries what the failed Run's Triggers asked for, and the Ledger keeps it with the Run, so the
   * count survives any core restart. A Run whose every Trigger has it is a retry.
   */
  readonly retry?: number;
}

/** A Ticket as a person wrote it, read outside the Runner for the agent to work from. */
export interface TicketContent {
  readonly title: string;
  readonly body: string;
}


/** Commits a Run produced, as a git bundle stored outside the Runner. Bundles outlive their Runner. */
export interface Bundle {
  readonly location: string;
  readonly headSha: string;
  /** The commit the Run started from (the bundle's prerequisite): the branch tip, or main's tip for a new branch. */
  readonly baseSha?: string;
}

/** "non-fast-forward" means the branch moved while the Run worked on it. */
export type PushResult = { readonly accepted: true } | { readonly accepted: false; readonly reason: "non-fast-forward" | (string & {}) };

/**
 * How `head` relates to the tip of `base`: "ahead" if base's tip is a proper ancestor of head (head sits on it),
 * "identical" if they are the same commit, "behind" if head is an ancestor of base's tip, else "diverged".
 */
export type CommitStatus = "ahead" | "identical" | "behind" | "diverged";

export interface CommitComparison {
  readonly status: CommitStatus;
  /** The commit `base` resolved to. */
  readonly baseSha: string;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
}

export type CheckConclusion = "success" | "failure";

/** What a Verify Run reports: the result of running the Check recipe, with no agent present. */
export interface CheckResult {
  readonly conclusion: CheckConclusion;
  readonly summary: string;
}

/**
 * How GitHub says a completed check run ended. Only `success` lets the factory merge on a required independent check
 * (ADR-0019); GitHub's branch protection also counts `neutral` and `skipped` as passing, the factory doesn't.
 */
export type CheckRunConclusion = "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required" | "stale" | (string & {});

/** A check run on a commit, as GitHub lists it: the newest of its name from each App. */
export interface CheckRunReport {
  readonly name: string;
  /** The slug of the GitHub App that posted it, such as `github-actions`. */
  readonly app: string;
  /** `pending` covers GitHub's queued, in-progress, waiting and requested. */
  readonly status: "pending" | "completed";
  /** Set once completed. */
  readonly conclusion?: CheckRunConclusion;
  /** The check run's page on GitHub, for a human. */
  readonly url?: string;
}

export type ReviewVerdict = "pass" | "changes-requested";

/** What a review Run concluded about a PR head. Review never commits; its findings are all it leaves. */
export interface ReviewReport {
  readonly verdict: ReviewVerdict;
  readonly findings: readonly string[];
}

/** How a file differs between a base and a head. */
export interface ChangedFile {
  /** The path at the head (for a removed file, the path it had). */
  readonly path: string;
  readonly status: "added" | "modified" | "removed" | "renamed";
  /** For a renamed file, the path it had at the base. */
  readonly previousPath?: string;
  /** The lines the head adds to the file, or undefined if GitHub gave no patch (a binary or very large diff). */
  readonly addedLines?: readonly string[];
}

/** Every file a head changes relative to a base. */
export interface ChangedFiles {
  readonly files: readonly ChangedFile[];
  /** False when the host listed only some of the files (GitHub's compare stops at 300). */
  readonly complete: boolean;
}

/** GitHub's merge of a base branch into a PR's branch: the merge commit and its parents (the branch's tip first). */
export type BaseMergeResult =
  | { readonly status: "merged"; readonly sha: string; readonly parents: readonly string[] }
  | { readonly status: "up-to-date" }
  | { readonly status: "conflict" };

/**
 * What one read of GitHub activity found. A window too long to read in one go is cut: then `events` is complete only
 * for events before `cutAt`, the oldest part of the window, and the caller reads on from `cutAt` next time (#44).
 */
export interface ActivityListing {
  /** Activity at or after `since`. Polls overlap, so the same event may be returned more than once. */
  readonly events: readonly GitHubEvent[];
  /**
   * Set when the listing was cut: every event in the window before this time is in `events`, and events at or after
   * it may be missing. Any listed events at or after it are for a later read to handle. Unset: complete up to now.
   */
  readonly cutAt?: Date;
}

export interface GitHubPort {
  /** Activity at or after `since`, oldest part first if the window is too long to read in one go (ADR-0007, #44). */
  listActivity(since: Date): Promise<ActivityListing>;
  /** Whether `user` has write access (push permission or higher) to `repo`. */
  hasWriteAccess(req: { repo: string; user: string }): Promise<boolean>;
  /** Fast-forward only. There is deliberately no force-push: the factory never overwrites a branch. */
  pushBundle(req: { repo: string; branch: string; bundle: Bundle; fastForwardOnly: true }): Promise<PushResult>;
  /** The open PR whose head is `head`, if any. Each Ticket has one branch and one PR. */
  findPullRequest(req: { repo: string; head: string }): Promise<PullRequest | undefined>;
  openPullRequest(req: { repo: string; head: string; base: string; title: string; body: string; draft: boolean }): Promise<PullRequest>;
  commentOnTicket(req: TicketRef & { body: string }): Promise<void>;
  /** A Ticket's title and body, or undefined if there is no such Ticket. */
  readTicket(req: TicketRef): Promise<TicketContent | undefined>;
  labelTicket(req: TicketRef & { label: string }): Promise<void>;
  /** A file's content at `ref` (branch or commit SHA), or undefined if it doesn't exist there. */
  readFile(req: { repo: string; ref: string; path: string }): Promise<string | undefined>;
  /**
   * The files whose content differs between `head` and its merge base with `base`, with how each changed: what `head`
   * changed, as GitHub's `base...head` compare lists it.
   */
  changedFiles(req: { repo: string; base: string; head: string }): Promise<ChangedFiles>;
  /** Posts a check run on `headSha` as the factory's GitHub App. */
  postCheckRun(req: { repo: string; headSha: string; name: string; conclusion: CheckConclusion; summary: string }): Promise<void>;
  labelPullRequest(req: { repo: string; number: number; label: string }): Promise<void>;
  /** Posts a PR review on `headSha` as the factory's GitHub App. */
  postPullRequestReview(req: { repo: string; number: number; headSha: string; verdict: ReviewVerdict; body: string }): Promise<void>;
  /** How commit `head` relates to the current tip of `base` (a branch or commit). */
  compareCommits(req: { repo: string; base: string; head: string }): Promise<CommitComparison>;
  /**
   * Moves `branch` to `sha`, a commit already in the repo, as the factory's GitHub App, only if that is a fast-forward
   * of the branch's current tip. The check and the move are one atomic ref update on GitHub (compare-and-swap), so a
   * branch that moved meanwhile rejects it with "non-fast-forward". There is deliberately no force option.
   */
  fastForwardBranch(req: { repo: string; branch: string; sha: string }): Promise<PushResult>;
  /**
   * Merges `base` into `branch` on GitHub, as the factory's GitHub App, with a new merge commit on top of the branch's
   * tip. Never rewrites the branch. "up-to-date" when the branch already contains `base`; "conflict" when GitHub can't
   * merge them, which changes nothing.
   */
  mergeBaseIntoBranch(req: { repo: string; branch: string; base: string }): Promise<BaseMergeResult>;
  /** Takes a draft PR out of draft, so it asks for a human review. Harmless on a PR that isn't a draft. */
  markPullRequestReady(req: { repo: string; number: number }): Promise<void>;
  /**
   * The check runs named `name` on commit `sha`: the newest from each App that posted one, with the App's slug, so a
   * caller can tell a check another system ran from one the factory's own App posted (ADR-0019). A read.
   */
  listCheckRuns(req: { repo: string; sha: string; name: string }): Promise<readonly CheckRunReport[]>;
}

/** What an explore Run concluded: an easy call to hand off to implement, or one for a human. */
export type ExploreReport =
  | { readonly findings: string; readonly next: "implement" }
  | { readonly findings: string; readonly next: "escalate"; readonly reason: string };

export interface RunnerPort {
  /**
   * Verify Runs also get the commit to check and the Check recipe, which the core reads from the base branch; review
   * Runs get the PR head. Repo guidance isn't passed: the Runner reads it from the base branch as seeded.
   */
  start(
    req: TicketRef & {
      runId: string;
      task: Task;
      branch: string;
      triggers: readonly Trigger[];
      headSha?: string;
      checkRecipe?: string;
      /** The model an agent Run uses, from the Target repo registry. Verify Runs have no agent and no model. */
      model?: ModelId;
      /** The Ticket an agent Run works on, as its author wrote it. Verify Runs have no agent and get none. */
      ticketContent?: TicketContent;
    },
  ): Promise<void>;
  fetchCommits(runId: string): Promise<Bundle>;
  /** The result of a finished Verify Run. */
  fetchCheckResult(runId: string): Promise<CheckResult>;
  /** The report a finished review Run left, stored outside the Runner like a bundle. */
  fetchReview(runId: string): Promise<ReviewReport>;
  /** The report a finished explore Run left, stored outside the Runner like a bundle. */
  fetchExploreReport(runId: string): Promise<ExploreReport>;
  terminate(runId: string): Promise<void>;
}

/** A Run as the Ledger records it at Claim time. */
export interface RunRecord extends TicketRef {
  readonly runId: string;
  readonly task: Task;
  readonly triggers: readonly Trigger[];
  readonly startedAt: Date;
  /**
   * This Run's 1-based position among the Runs claimed for its Ticket since the Run count was last reset. Every Run
   * counts, whatever its Task or outcome (follow-ups, Handoffs, swept and Stale Runs alike), except Runs the merge lane
   * caused (`laneRun` on every Trigger, ADR-0010): those count toward `laneRunNumber` instead, and their `runNumber`
   * is the count so far, unchanged.
   */
  readonly runNumber: number;
  /** Set only on a Run the merge lane caused: its 1-based position among such Runs since the Run count was last reset. */
  readonly laneRunNumber?: number;
}

export type ClaimResult =
  | { readonly outcome: "claimed"; readonly run: RunRecord }
  | { readonly outcome: "coalesced" } // the Ticket already has an active Run; the Trigger is stored for a follow-up Run
  | { readonly outcome: "duplicate" }; // this Trigger was already seen

export type SlotResult =
  | "acquired" // this call took the slot: the Run may start
  | "held" // the Run already holds a slot (a repeated or racing call); it must not start twice
  | "queued" // all slots are taken; the Run waits in the queue
  | "over-share"; // slots are free, but the Run's repo holds its share of them; the Run waits in the queue

export interface RunningRun {
  readonly run: RunRecord;
  readonly lastSeenAt: Date;
}

/** A Ticket with no Run, as the release of its last Claim left it (#38). */
export interface IdleTicket extends TicketRef {
  /** The Run whose Claim was released. */
  readonly runId: string;
  /** When it was released. */
  readonly since: Date;
}

export type RunOutcome =
  | "pr-opened"
  | "pr-updated" // a Run pushed onto the branch of the Ticket's existing PR
  | "verify-passed"
  | "verify-failed"
  | "merged" // review passed on an Autonomous repo, and the factory fast-forwarded the base branch to the Verified head
  | "ready-for-review" // review passed, and the PR waits for a human merge (not Autonomous, or it changes what Verify runs)
  | "base-moved" // review passed, but the base branch moved since Verify, so the PR went to rework instead of merging
  | "merge-refused" // review passed, but GitHub refused the fast-forward for a reason other than the base moving; escalated
  | "push-refused" // GitHub refused the Run's push for a reason other than the branch moving; escalated, bundle kept
  | "changes-requested"
  | "handed-off" // explore finished and handed off to implement
  | "escalated" // the factory handed the Ticket to a human instead of starting (or after) a Run
  | "failed" // the Run ended without finishing (Runner or workflow step failed or timed out); nothing was written
  | "heartbeat-lost" // the sweep reclaimed the Run's Claim and slot after it stopped heartbeating
  | "stale" // the Run's push was rejected because its branch moved; its bundle is kept for a follow-up Run
  | "merge-queued" // review passed on an Autonomous repo, and the PR waits in its repo's merge lane (ADR-0008)
  | "checks-pending" // Verify and review passed, and the PR holds its lane's turn until its required independent checks report (ADR-0019)
  | "checks-failed"; // Verify and review passed, but a required independent check failed or never reported; escalated (ADR-0019)

export interface RunOutcomeRecord extends TicketRef {
  readonly runId: string;
  readonly task: Task;
  readonly outcome: RunOutcome;
  readonly prUrl?: string;
  readonly bundle?: Bundle; // set for Stale Runs and refused pushes, whose work is kept
  readonly startedAt: Date;
  readonly finishedAt: Date;
}

/**
 * A Run's one Ledger record: what it was claimed for, and how it ended. `startedAt` is when the Run was claimed.
 * The outcome fields are unset while the Run is in flight; once set they never change, so the record keeps the
 * Run's first outcome even if a late or repeated callback reports it again.
 */
export interface LedgerRecord extends RunRecord {
  readonly outcome?: RunOutcome;
  readonly prUrl?: string;
  readonly bundle?: Bundle;
  readonly finishedAt?: Date;
  /** finishedAt minus startedAt, in milliseconds. */
  readonly durationMs?: number;
  /** When the Run took its concurrency slot. Unset for a Run that never got one (escalated, or still queued). */
  readonly slotAcquiredAt?: Date;
  /**
   * When the Run's Runner was first seen alive: its first heartbeat, which the Run workflow sends from outside the
   * Runner right after starting it. Unset for a Run whose Runner never started.
   */
  readonly runnerStartedAt?: Date;
}

/** A PR that passed review, waiting in its repo's merge lane (ADR-0008). */
export interface MergeLaneEntry extends TicketRef {
  readonly pr: number;
  /** The commit to merge: the reviewed head, or that head with main merged in by the lane. */
  readonly headSha: string;
  readonly prUrl?: string;
}

/**
 * Where an entry stands in its lane (ADR-0010). Every entry keeps the place it first got, whatever its state.
 * - `ready`: waits for its turn.
 * - `away`: its merge conflicted, or its lane Verify failed, and its PR is in the rework round the lane started. The
 *   lane skips it until review passes again and `enqueueMerge` makes it ready, in its old place.
 * - `waiting`: its merge conflicted while an older entry was away. The lane skips it until no older entry is away,
 *   then merges `main` in again, so conflicting PRs rework one at a time, oldest first.
 */
export type LaneEntryState = "ready" | "away" | "waiting";

export interface LaneEntry {
  readonly entry: MergeLaneEntry;
  readonly state: LaneEntryState;
  /** When the entry was last enqueued, or last ended a turn `away` or `waiting`. */
  readonly since: Date;
}

/** How a merge turn ends: the entry stays ready in its place, leaves the lane, or keeps its place `away` or `waiting`. */
export type TurnEnd = "stay" | "leave" | "away" | "waiting";

/** The one PR per repo whose merge is in progress. */
export interface MergeTurn {
  /** Unique to this turn, so the Trigger the lane raises in it is too. */
  readonly id: string;
  readonly entry: MergeLaneEntry;
  readonly since: Date;
  /** The Run working in the turn: the lane's Verify Run for it, once started, or the review Run merging it (ADR-0014). */
  readonly runId?: string;
}

/** GitHub writes sent (or reserved) in the 5 minutes from `start`. */
export interface WriteBucket {
  readonly start: Date;
  readonly used: number;
}

/**
 * GitHub writes per App identity, as the Ledger keeps them (ADR-0011): the next free send time, and the writes per
 * 5-minute bucket over the last hour, oldest first.
 */
export interface WriteBudgetState {
  readonly nextSendAt: Date;
  readonly buckets: readonly WriteBucket[];
}

/** How one write is reserved. */
export interface WritePolicy {
  /** How far apart writes are sent. */
  readonly spacingMs: number;
  /** The longest wait this caller will take; a longer one is refused. */
  readonly maxWaitMs: number;
  /** If set, a write that would take the last hour's writes over this is refused. */
  readonly hourlyBudget?: number;
}

export type WriteReservation =
  | { readonly reserved: true; readonly sendAt: Date }
  | { readonly reserved: false; readonly reason: "backlog" | "hourly-budget"; readonly retryAt: Date };

export interface LedgerPort {
  /**
   * Atomically drops duplicate Triggers (by ID) and takes the Ticket's Claim if no Run is active.
   * A new Run also carries any coalesced Triggers still stored against the Ticket. The same atomic write puts the new
   * Run in the queue, so a Claimed Run is always queued, holding a slot, or ended: a core that crashes before asking
   * for its slot leaves it where `listQueued` finds it (ADR-0016).
   */
  claim(trigger: Trigger, now: Date): Promise<ClaimResult>;
  /**
   * Whether `claim` already recorded a Trigger with this ID, so claiming it again would only drop it as a duplicate.
   * May lag a claim made moments ago; a caller that then claims anyway is still safe.
   */
  hasTrigger(id: string): Promise<boolean>;
  /**
   * Atomically takes the Ticket's Claim for one follow-up Run carrying every coalesced Trigger, if no Run is
   * active and any are stored. The follow-up's Task is its latest Trigger's. Returns undefined otherwise. Like
   * `claim`, it queues the new Run in the same atomic write.
   */
  claimFollowUp(ticket: TicketRef, now: Date): Promise<RunRecord | undefined>;
  getRun(runId: string): Promise<RunRecord | undefined>;
  /**
   * Atomically takes one of `cap` global concurrency slots for a Claimed Run (a conditional write, idempotent per
   * Run). Taking the slot takes the Run out of the queue, in the same write. When all are taken the Run stays queued,
   * not rejected, and `listQueued` returns it until it gets a slot.
   * With `repoCap`, the same atomic write also holds the Run's repo to at most `repoCap` slots ("over-share"
   * otherwise, also queued). Every slot counts toward its repo, whether or not its own call gave a `repoCap`.
   * Taking the slot sets the Run's `slotAcquiredAt`.
   */
  acquireSlot(runId: string, cap: number, now: Date, repoCap?: number): Promise<SlotResult>;
  /** Frees the Run's slot. Idempotent; never frees another Run's slot. Also drops the Run from the queue. */
  releaseSlot(runId: string): Promise<void>;
  /**
   * Puts a Claimed Run in the queue without trying for a slot, keeping its place if it is already queued: for a Run
   * the write budget holds back (ADR-0011). Ignored for a Run that holds a slot. Every Run is queued at its Claim
   * (ADR-0016), so this only matters for a Run claimed before that was so.
   */
  enqueue(runId: string, now: Date): Promise<void>;
  /** Runs waiting for a slot, oldest first: every Claimed Run that holds no slot and hasn't left the queue. */
  listQueued(): Promise<readonly RunRecord[]>;
  /**
   * Records that a slot-holding Run is alive. Ignored for a Run that holds no slot (queued, or already reclaimed).
   * The first heartbeat also sets the Run's `runnerStartedAt`, once.
   */
  heartbeat(runId: string, now: Date): Promise<void>;
  /** Runs holding a slot, each last seen at its latest heartbeat, or when it took the slot if it hasn't sent one. */
  listRunning(): Promise<readonly RunningRun[]>;
  /**
   * Records how a Run ended on its Ledger record, atomically and only once: true if this call recorded it, false if
   * the Run already had an outcome (the first one is kept) or is unknown.
   */
  recordOutcome(record: RunOutcomeRecord): Promise<boolean>;
  /** The Run's Ledger record, or undefined for an unknown Run. */
  getLedgerRecord(runId: string): Promise<LedgerRecord | undefined>;
  /**
   * Frees the Run's Claim on its Ticket, if it still holds it. The same write records the Ticket as idle, left by this
   * Run at `now`, for the sweep's stranded-Ticket check (#38). Idempotent; never frees another Run's Claim.
   */
  release(runId: string, now: Date): Promise<void>;
  /**
   * Tickets left with no Run since their last Claim was released, each with the Run that released it. A new Claim of
   * the Ticket, or a follow-up, removes it in the Claim's own write (#38).
   */
  listIdleTickets(): Promise<readonly IdleTicket[]>;
  /** Forgets `ticket`'s idle record, only if `runId` still left it, so a newer release isn't lost. */
  forgetIdleTicket(ticket: TicketRef, runId: string): Promise<void>;
  /**
   * Where the next poll reads GitHub activity from: the poll cursor (ADR-0007). Undefined before the first poll that
   * finished. Only a poll that handled every event up to a point moves it, so a failed poll loses nothing.
   */
  pollFrom(): Promise<Date | undefined>;
  /** Moves the poll cursor forward to `at`. Never moves it back, so a slow poll can't undo a later one. */
  advancePollFrom(at: Date): Promise<void>;
  /**
   * Puts a PR at the back of its repo's merge lane, ready, or, if its Ticket is already in the lane, updates its entry
   * in place and makes it ready, keeping its position (ADR-0008, ADR-0010).
   */
  enqueueMerge(entry: MergeLaneEntry, now: Date): Promise<void>;
  /**
   * Atomically gives the lane's turn to its oldest eligible entry and returns it, if no one holds the turn: a `ready`
   * entry, or a `waiting` one with no older entry `away`. Undefined if there is none or the turn is held, so at most
   * one merge per repo is ever in progress.
   */
  takeMergeTurn(repo: string, now: Date): Promise<MergeTurn | undefined>;
  mergeTurn(repo: string): Promise<MergeTurn | undefined>;
  /** Every entry in the repo's lane, oldest first, whatever its state. */
  listMergeLane(repo: string): Promise<readonly LaneEntry[]>;
  /** Records the Run working in the turn `ticket` holds. Ignored if it doesn't hold the turn. */
  setMergeTurnRun(repo: string, ticket: number, runId: string): Promise<void>;
  /**
   * Frees the turn if `ticket` holds it, and does with its entry as `end` says: `stay` keeps it ready at its place, to
   * be tried again; `leave` drops it from the lane (merged, or handed elsewhere); `away` and `waiting` keep its place
   * in that state, from `now` (ADR-0010).
   */
  endMergeTurn(repo: string, ticket: number, end: TurnEnd, now: Date): Promise<void>;
  /**
   * Drops `ticket`'s entry from the lane, unless it holds the turn (its turn's end decides). True if it dropped one.
   * For a PR whose rework round ended without coming back: escalated, handed to a human, or abandoned.
   */
  leaveMergeLane(repo: string, ticket: number): Promise<boolean>;
  /** Every repo with entries in its merge lane or a turn held, for the sweep to keep lanes moving. */
  listMergeLanes(): Promise<readonly string[]>;
  /** The factory's GitHub write budget as it stands, or undefined before its first write (ADR-0011). */
  writeBudget(): Promise<WriteBudgetState | undefined>;
  /**
   * Reserves a send time for one GitHub write, atomically across every caller (one conditional write): the next free
   * one, never before `now`, as `reserveWrite` in `write-budget.ts` decides. A refused reservation changes nothing.
   * The paced writer calls this before every write; reads never do.
   */
  reserveWrite(now: Date, policy: WritePolicy): Promise<WriteReservation>;
  /** Moves the next free send time out to `until`, never back: GitHub pushed back, so every caller waits. */
  pushBackWrites(until: Date): Promise<void>;
}

/** A Target repo's latest Runner snapshot build, started or finished. */
export interface SnapshotBuild {
  /** Main's commit the build holds. */
  readonly mainSha: string;
  /** The Runner image definition the build holds; undefined for builds recorded before definitions were. */
  readonly definitionHash?: string;
  readonly startedAt: Date;
  readonly state: "building" | "ready" | "failed";
}

/** Builds each Target repo's Runner snapshot (a checkout of main with its dependencies), outside the Runner. */
export interface SnapshotPort {
  /** Main's current tip on GitHub. */
  mainTip(repo: string): Promise<string>;
  /** A content hash of everything besides main that a build would bake into the snapshot now (the Runner image definition). */
  definitionHash(repo: string): Promise<string>;
  latestBuild(repo: string): Promise<SnapshotBuild | undefined>;
  /** Starts a build of the repo's snapshot from main's current tip. */
  build(repo: string): Promise<void>;
}

export interface ClockPort {
  now(): Date;
}

export interface Ports {
  readonly github: GitHubPort;
  readonly runner: RunnerPort;
  readonly ledger: LedgerPort;
  readonly clock: ClockPort;
}
