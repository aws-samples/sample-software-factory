// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type {
  ClaimResult,
  IdleTicket,
  LaneEntry,
  LedgerPort,
  LedgerRecord,
  MergeLaneEntry,
  MergeTurn,
  RunOutcomeRecord,
  RunningRun,
  RunRecord,
  SlotResult,
  TicketRef,
  Trigger,
  TurnEnd,
  WriteBudgetState,
  WritePolicy,
  WriteReservation,
} from "../core/ports.js";
import { pushBack, reserveWrite } from "../core/write-budget.js";

/** In-memory Ledger with the same conditional semantics the DynamoDB adapter must provide. */
export class FakeLedger implements LedgerPort {
  readonly claims: TicketRef[] = [];
  readonly releasedClaims: TicketRef[] = [];
  /** Every outcome the core reported, in order, including any a Run's record didn't keep. */
  readonly outcomes: RunOutcomeRecord[] = [];
  readonly releasedSlots: string[] = []; // runIds
  readonly #seenTriggers = new Set<string>();
  readonly #activeRun = new Map<string, string>(); // ticket key -> runId
  readonly #pending = new Map<string, Trigger[]>(); // ticket key -> coalesced Triggers
  readonly #runs = new Map<string, RunRecord>();
  readonly #records = new Map<string, LedgerRecord>(); // runId -> the Run's record, once it has an outcome
  readonly #slots = new Map<string, Date>(); // runId -> last seen: when the slot was taken, or the latest heartbeat
  readonly #queue: string[] = []; // runIds waiting for a slot, oldest first
  readonly #idle = new Map<string, IdleTicket>(); // ticket key -> the release that left it with no Run (#38)
  readonly #timings = new Map<string, { slotAcquiredAt?: Date; runnerStartedAt?: Date }>(); // runId -> when it got a slot, and was first seen
  readonly #runCounts = new Map<string, number>(); // ticket key -> Runs claimed since the count was last reset
  readonly #laneRunCounts = new Map<string, number>(); // ticket key -> Runs the merge lane caused, since the same reset
  #pollFrom: Date | undefined;
  readonly #lanes = new Map<string, LaneEntry[]>(); // repo -> entries, oldest first
  readonly #turns = new Map<string, MergeTurn>(); // repo -> the turn held
  #nextRun = 1;
  #nextTurn = 1;
  #writes: WriteBudgetState | undefined;

  async claim(trigger: Trigger, now: Date): Promise<ClaimResult> {
    if (this.#seenTriggers.has(trigger.id)) return { outcome: "duplicate" };
    this.#seenTriggers.add(trigger.id);

    const key = ticketKey(trigger);
    if (trigger.resetsRunCount) {
      // in the same atomic write as the dedupe
      this.#runCounts.set(key, 0);
      this.#laneRunCounts.set(key, 0);
    }
    if (this.#activeRun.has(key)) {
      this.#pending.set(key, [...(this.#pending.get(key) ?? []), trigger]);
      return { outcome: "coalesced" };
    }

    return { outcome: "claimed", run: this.#startRun(key, [...(this.#pending.get(key) ?? []), trigger], now) };
  }

  async hasTrigger(id: string): Promise<boolean> {
    return this.#seenTriggers.has(id);
  }

  async claimFollowUp(ticket: TicketRef, now: Date): Promise<RunRecord | undefined> {
    const key = ticketKey(ticket);
    const pending = this.#pending.get(key) ?? [];
    if (this.#activeRun.has(key) || pending.length === 0) return undefined;
    return this.#startRun(key, pending, now);
  }

  /** Takes the Claim for a new Run carrying `triggers`, consuming any coalesced Triggers, and queues the Run. */
  #startRun(key: string, triggers: readonly Trigger[], now: Date): RunRecord {
    const latest = triggers[triggers.length - 1]!;
    const lane = triggers.every((t) => t.laneRun);
    const runNumber = (this.#runCounts.get(key) ?? 0) + (lane ? 0 : 1);
    this.#runCounts.set(key, runNumber);
    const laneRunNumber = lane ? (this.#laneRunCounts.get(key) ?? 0) + 1 : undefined;
    if (laneRunNumber !== undefined) this.#laneRunCounts.set(key, laneRunNumber);
    const run: RunRecord = {
      runId: `run-${this.#nextRun++}`,
      repo: latest.repo,
      ticket: latest.ticket,
      task: latest.task,
      triggers: [...triggers],
      startedAt: now,
      runNumber,
      ...(laneRunNumber === undefined ? {} : { laneRunNumber }),
    };
    this.#pending.delete(key);
    this.#idle.delete(key); // in the same atomic write as the Claim (#38)
    this.#activeRun.set(key, run.runId);
    this.#runs.set(run.runId, run);
    this.#queue.push(run.runId); // in the same atomic write as the Claim (ADR-0016)
    this.claims.push({ repo: run.repo, ticket: run.ticket });
    return run;
  }

  async getRun(runId: string): Promise<RunRecord | undefined> {
    return this.#runs.get(runId);
  }

  async acquireSlot(runId: string, cap: number, now: Date, repoCap?: number): Promise<SlotResult> {
    if (this.#slots.has(runId)) return "held";
    const repo = this.#runs.get(runId)?.repo;
    const full = this.#slots.size >= cap;
    const overShare = repoCap !== undefined && [...this.#slots.keys()].filter((id) => this.#runs.get(id)?.repo === repo).length >= repoCap;
    if (full || overShare) {
      if (!this.#queue.includes(runId)) this.#queue.push(runId);
      return full ? "queued" : "over-share";
    }
    this.#slots.set(runId, now);
    this.#timings.set(runId, { slotAcquiredAt: now });
    this.#dequeue(runId);
    return "acquired";
  }

  async releaseSlot(runId: string): Promise<void> {
    this.#dequeue(runId);
    if (!this.#slots.delete(runId)) return;
    this.releasedSlots.push(runId);
  }

  async enqueue(runId: string): Promise<void> {
    if (this.#slots.has(runId) || this.#queue.includes(runId)) return;
    this.#queue.push(runId);
  }

  async listQueued(): Promise<readonly RunRecord[]> {
    return this.#queue.map((runId) => this.#runs.get(runId)!);
  }

  async heartbeat(runId: string, now: Date): Promise<void> {
    if (!this.#slots.has(runId)) return;
    this.#slots.set(runId, now);
    const timings = this.#timings.get(runId)!;
    timings.runnerStartedAt ??= now;
  }

  async listRunning(): Promise<readonly RunningRun[]> {
    return [...this.#slots].map(([runId, lastSeenAt]) => ({ run: this.#runs.get(runId)!, lastSeenAt }));
  }

  #dequeue(runId: string): void {
    const i = this.#queue.indexOf(runId);
    if (i >= 0) this.#queue.splice(i, 1);
  }

  async recordOutcome(record: RunOutcomeRecord): Promise<boolean> {
    this.outcomes.push(record);
    const run = this.#runs.get(record.runId);
    if (!run || this.#records.has(record.runId)) return false;
    this.#records.set(record.runId, {
      ...run,
      outcome: record.outcome,
      ...(record.prUrl === undefined ? {} : { prUrl: record.prUrl }),
      ...(record.bundle === undefined ? {} : { bundle: record.bundle }),
      finishedAt: record.finishedAt,
      durationMs: record.finishedAt.getTime() - record.startedAt.getTime(),
    });
    return true;
  }

  async getLedgerRecord(runId: string): Promise<LedgerRecord | undefined> {
    const record = this.#records.get(runId) ?? this.#runs.get(runId);
    return record && { ...record, ...this.#timings.get(runId) };
  }

  async release(runId: string, now: Date): Promise<void> {
    const run = this.#runs.get(runId);
    if (!run) return;
    const key = ticketKey(run);
    if (this.#activeRun.get(key) !== runId) return; // releasing is idempotent and never frees someone else's Claim
    this.#activeRun.delete(key);
    this.#idle.set(key, { repo: run.repo, ticket: run.ticket, runId, since: now }); // in the same atomic write
    this.releasedClaims.push({ repo: run.repo, ticket: run.ticket });
  }

  async listIdleTickets(): Promise<readonly IdleTicket[]> {
    return [...this.#idle.values()];
  }

  async forgetIdleTicket(ticket: TicketRef, runId: string): Promise<void> {
    const key = ticketKey(ticket);
    if (this.#idle.get(key)?.runId === runId) this.#idle.delete(key);
  }

  async pollFrom(): Promise<Date | undefined> {
    return this.#pollFrom;
  }

  async advancePollFrom(at: Date): Promise<void> {
    if (this.#pollFrom === undefined || at.getTime() > this.#pollFrom.getTime()) this.#pollFrom = at;
  }

  async enqueueMerge(entry: MergeLaneEntry, now: Date): Promise<void> {
    const lane = this.#lanes.get(entry.repo) ?? [];
    const i = lane.findIndex((e) => e.entry.ticket === entry.ticket);
    const next: LaneEntry = { entry: { ...entry }, state: "ready", since: now };
    if (i >= 0) lane[i] = next;
    else lane.push(next);
    this.#lanes.set(entry.repo, lane);
    const turn = this.#turns.get(entry.repo);
    if (turn?.entry.ticket === entry.ticket) this.#turns.set(entry.repo, { ...turn, entry: { ...entry } });
  }

  async takeMergeTurn(repo: string, now: Date): Promise<MergeTurn | undefined> {
    if (this.#turns.has(repo)) return undefined;
    const lane = this.#lanes.get(repo) ?? [];
    const next = lane.find((e, i) => e.state === "ready" || (e.state === "waiting" && !lane.slice(0, i).some((o) => o.state === "away")));
    if (!next) return undefined;
    const turn: MergeTurn = { id: `turn-${this.#nextTurn++}`, entry: next.entry, since: now };
    this.#turns.set(repo, turn);
    return turn;
  }

  async mergeTurn(repo: string): Promise<MergeTurn | undefined> {
    return this.#turns.get(repo);
  }

  async listMergeLane(repo: string): Promise<readonly LaneEntry[]> {
    return (this.#lanes.get(repo) ?? []).map((e) => ({ ...e, entry: { ...e.entry } }));
  }

  async leaveMergeLane(repo: string, ticket: number): Promise<boolean> {
    if (this.#turns.get(repo)?.entry.ticket === ticket) return false;
    const lane = this.#lanes.get(repo) ?? [];
    const kept = lane.filter((e) => e.entry.ticket !== ticket);
    this.#lanes.set(repo, kept);
    return kept.length < lane.length;
  }

  async setMergeTurnRun(repo: string, ticket: number, runId: string): Promise<void> {
    const turn = this.#turns.get(repo);
    if (turn?.entry.ticket === ticket) this.#turns.set(repo, { ...turn, runId });
  }

  async endMergeTurn(repo: string, ticket: number, end: TurnEnd, now: Date): Promise<void> {
    if (this.#turns.get(repo)?.entry.ticket !== ticket) return;
    this.#turns.delete(repo);
    const lane = this.#lanes.get(repo) ?? [];
    if (end === "leave") {
      this.#lanes.set(repo, lane.filter((e) => e.entry.ticket !== ticket));
      return;
    }
    const i = lane.findIndex((e) => e.entry.ticket === ticket);
    if (i < 0) return;
    if (end === "stay") lane[i] = { ...lane[i]!, state: "ready" };
    else lane[i] = { ...lane[i]!, state: end, since: now };
  }

  async listMergeLanes(): Promise<readonly string[]> {
    return [...new Set([...this.#turns.keys(), ...[...this.#lanes].filter(([, l]) => l.length > 0).map(([r]) => r)])];
  }

  async writeBudget(): Promise<WriteBudgetState | undefined> {
    return this.#writes && { nextSendAt: this.#writes.nextSendAt, buckets: this.#writes.buckets.map((b) => ({ ...b })) };
  }

  async reserveWrite(now: Date, policy: WritePolicy): Promise<WriteReservation> {
    const { reservation, next } = reserveWrite(this.#writes, now, policy);
    if (next) this.#writes = next;
    return reservation;
  }

  async pushBackWrites(until: Date): Promise<void> {
    this.#writes = pushBack(this.#writes, until) ?? this.#writes;
  }
}

function ticketKey(t: TicketRef): string {
  return `${t.repo}#${t.ticket}`;
}
