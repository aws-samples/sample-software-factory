// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// DynamoDB Ledger: the LedgerPort on one table with a string partition key `pk` and sort key `sk`.
// Every check-then-write is a conditional write or a transaction, so concurrent Lambdas get the same answers the
// in-memory fake gives (the shared Ledger contract suite holds both to that).
// A Run's Ledger record is its RUN item: written at Claim time, and given its outcome once, by a conditional update.
// The Claim's transaction also writes the Run's QUEUE item (ADR-0016), which acquireSlot's transaction deletes as it
// takes the slot, so a Claimed Run is always queued, holding a slot, or ended.
// A repo's merge lane (ADR-0008) is the partition LANE#<repo>: one ENTRY#<ticket> item per waiting PR, ordered by its
// `order` attribute and carrying its `state` (ADR-0010; none means ready), and a TURN item while a merge is in
// progress, created only if absent. LANES lists the repos.
// IDLE / <repo>#<ticket> records a Ticket left with no Run (#38): written in release's transaction with the Claim's
// removal, deleted in every Claim's transaction, and read by the sweep's stranded-Ticket check.
// GITHUB_WRITES / APP#<appId> is the GitHub App's write budget (ADR-0011): its next free send time and its writes per
// 5-minute bucket over the last hour, reserved by a consistent read and one Put conditional on the item's version.
// A write that meets another Lambda's transaction on an item is rejected, never applied, and so is retried briefly
// (#34, ADR-0015): TransactionConflictException for a single-item write, a TransactionConflict cancellation for a
// transaction. The SDK retries neither. A condition that failed is never retried: it is the answer.
import { randomUUID } from "node:crypto";
import { TransactionCanceledException, type DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import type {
  Bundle,
  ClaimResult,
  IdleTicket,
  LaneEntry,
  LaneEntryState,
  LedgerPort,
  LedgerRecord,
  MergeLaneEntry,
  MergeTurn,
  RunOutcome,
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
import { reserveWrite } from "../core/write-budget.js";

export interface DynamoDbLedgerOptions {
  readonly client: DynamoDBClient;
  readonly tableName: string;
  /** Prefixes every key, so independent Ledgers (e.g. contract-test runs) can share one table. */
  readonly keyPrefix?: string;
  /** The GitHub App whose write budget this Ledger keeps (ADR-0011): one item per App identity. */
  readonly githubAppId?: string;
  /** The wait before retry `retry` (from 0) of a write that met a transaction. Default `conflictBackoffMs`; tests pass 0. */
  readonly conflictRetryDelayMs?: (retry: number) => number;
}

interface TicketItem {
  readonly activeRunId?: string;
  readonly pending?: Trigger[];
  readonly runCount?: number;
  /** Runs the merge lane caused (ADR-0010). Missing on items written before it, which counts as 0. */
  readonly laneRunCount?: number;
  readonly version?: number;
}

interface RunItem {
  readonly runId: string;
  readonly repo: string;
  readonly ticket: number;
  readonly task: RunRecord["task"];
  readonly triggers: Trigger[];
  readonly startedAt: string;
  readonly runNumber: number;
  readonly laneRunNumber?: number;
  // Set once, when the Run ends.
  readonly outcome?: RunOutcome;
  readonly prUrl?: string;
  readonly bundle?: Bundle;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  // Set when the Run takes its slot, and at its first heartbeat.
  readonly slotAcquiredAt?: string;
  readonly runnerStartedAt?: string;
}

/** Optimistic-concurrency retries on a Ticket item before giving up. */
const MAX_ATTEMPTS = 20;

/** Tries of a write that keeps meeting other Lambdas' transactions, the first included, before its error is thrown. */
export const CONFLICT_ATTEMPTS = 8;
const CONFLICT_BASE_MS = 25;
const CONFLICT_MAX_WAIT_MS = 1_000;

/**
 * The wait before retry `retry` (from 0) of a write that met a transaction: full jitter over 25 ms, doubling, at most
 * 1 s. Every retry together waits at most about 2.6 s, and 1.3 s on average.
 */
export function conflictBackoffMs(retry: number, random: () => number = Math.random): number {
  return Math.floor(random() * Math.min(CONFLICT_MAX_WAIT_MS, CONFLICT_BASE_MS * 2 ** retry));
}

export class DynamoDbLedger implements LedgerPort {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #p: string;
  readonly #appId: string;
  readonly #conflictDelay: (retry: number) => number;

  constructor(options: DynamoDbLedgerOptions) {
    this.#appId = options.githubAppId ?? "default";
    this.#conflictDelay = options.conflictRetryDelayMs ?? ((retry) => conflictBackoffMs(retry));
    this.#db = DynamoDBDocumentClient.from(options.client, { marshallOptions: { removeUndefinedValues: true } });
    this.#table = options.tableName;
    this.#p = options.keyPrefix ?? "";
  }

  async claim(trigger: Trigger, now: Date): Promise<ClaimResult> {
    let seq: number | undefined; // the new Run's place in the queue, taken once, and only if the claim may make a Run
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const ticket = await this.#getTicket(trigger);
      const counts = trigger.resetsRunCount ? { runCount: 0, laneRunCount: 0 } : countsOf(ticket);
      const pending = ticket?.pending ?? [];
      const seen = { Put: { TableName: this.#table, Item: { pk: this.#k(`TRIGGER#${trigger.id}`), sk: "TRIGGER" }, ConditionExpression: "attribute_not_exists(pk)" } };

      if (ticket?.activeRunId !== undefined) {
        const items = [seen, this.#putTicket(trigger, ticket, { activeRunId: ticket.activeRunId, pending: [...pending, trigger], ...counts })];
        const result = await this.#transact(items);
        if (result === 0) return { outcome: "duplicate" };
        if (result === "ok") return { outcome: "coalesced" };
        continue; // the Ticket changed under us; read it again
      }

      const run = this.#newRun([...pending, trigger], counts, now);
      seq ??= await this.#nextQueueSeq();
      const items = [seen, this.#putTicket(trigger, ticket, { activeRunId: run.runId, pending: [], ...countsAfter(run, counts) }), this.#putRun(run), this.#putQueued(run.runId, now, seq), this.#deleteIdle(trigger)];
      const result = await this.#transact(items);
      if (result === 0) return { outcome: "duplicate" };
      if (result === "ok") return { outcome: "claimed", run };
    }
    throw new Error(`claim for ${trigger.repo}#${trigger.ticket}: too much contention`);
  }

  /** An eventually consistent read: a poll rereads each event several times, and a stale miss only costs a claim. */
  async hasTrigger(id: string): Promise<boolean> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: { pk: this.#k(`TRIGGER#${id}`), sk: "TRIGGER" }, ProjectionExpression: "pk" }));
    return Item !== undefined;
  }

  async claimFollowUp(ref: TicketRef, now: Date): Promise<RunRecord | undefined> {
    let seq: number | undefined;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const ticket = await this.#getTicket(ref);
      const pending = ticket?.pending ?? [];
      if (!ticket || ticket.activeRunId !== undefined || pending.length === 0) return undefined;

      const counts = countsOf(ticket);
      const run = this.#newRun(pending, counts, now);
      seq ??= await this.#nextQueueSeq();
      const result = await this.#transact([
        this.#putTicket(ref, ticket, { activeRunId: run.runId, pending: [], ...countsAfter(run, counts) }),
        this.#putRun(run),
        this.#putQueued(run.runId, now, seq),
        this.#deleteIdle(ref),
      ]);
      if (result === "ok") return run;
    }
    throw new Error(`claimFollowUp for ${ref.repo}#${ref.ticket}: too much contention`);
  }

  async getRun(runId: string): Promise<RunRecord | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: { pk: this.#k(`RUN#${runId}`), sk: "RUN" }, ConsistentRead: true }));
    return Item && toRunRecord(Item as RunItem);
  }

  /**
   * One transaction: the Run's slot item, the global counter (conditional on the cap), the Run's repo counter
   * (conditional on `repoCap`, if given) and leaving the queue. Either every count moves or none does.
   */
  async acquireSlot(runId: string, cap: number, now: Date, repoCap?: number): Promise<SlotResult> {
    const run = await this.getRun(runId);
    if (!run) throw new Error(`acquireSlot for unknown Run ${runId}`);
    const result = await this.#transact([
      { Put: { TableName: this.#table, Item: { pk: this.#k("SLOT"), sk: runId, lastSeenAt: now.toISOString() }, ConditionExpression: "attribute_not_exists(pk)" } },
      {
        Update: {
          TableName: this.#table,
          Key: { pk: this.#k("SLOTS"), sk: "COUNTER" },
          UpdateExpression: "SET held = if_not_exists(held, :zero) + :one",
          ConditionExpression: "attribute_not_exists(held) OR held < :cap",
          ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":cap": cap },
        },
      },
      {
        Update: {
          TableName: this.#table,
          Key: this.#repoCounterKey(run.repo),
          UpdateExpression: "SET held = if_not_exists(held, :zero) + :one",
          ...(repoCap === undefined
            ? { ExpressionAttributeValues: { ":zero": 0, ":one": 1 } }
            : { ConditionExpression: "attribute_not_exists(held) OR held < :cap", ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":cap": repoCap } }),
        },
      },
      { Delete: { TableName: this.#table, Key: { pk: this.#k("QUEUE"), sk: runId } } },
      // Last, and unconditional, so the indices of the conditions above stay what the result codes below expect.
      {
        Update: {
          TableName: this.#table,
          Key: { pk: this.#k(`RUN#${runId}`), sk: "RUN" },
          UpdateExpression: "SET slotAcquiredAt = :now",
          ExpressionAttributeValues: { ":now": now.toISOString() },
        },
      },
    ]);
    if (result === "ok") return "acquired";
    if (result === 0) return "held";

    // All slots are taken: join the queue once, keeping the position of the first request. Only while the Run holds no
    // slot, so a Run another Lambda started meanwhile is never left queued while it runs (#34); a failed condition
    // either way means there is nothing to do.
    await this.#joinQueue(runId, now);
    return result === 1 ? "queued" : "over-share"; // the first failed condition: the global cap wins over the share
  }

  async enqueue(runId: string, now: Date): Promise<void> {
    await this.#joinQueue(runId, now);
  }

  /** One transaction: join the queue, keeping any place already held, only if the Run holds no slot. */
  async #joinQueue(runId: string, now: Date): Promise<void> {
    const seq = await this.#nextQueueSeq();
    await this.#transact([
      { ConditionCheck: { TableName: this.#table, Key: { pk: this.#k("SLOT"), sk: runId }, ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: this.#table, Item: { pk: this.#k("QUEUE"), sk: runId, enqueuedAt: now.toISOString(), seq }, ConditionExpression: "attribute_not_exists(pk)" } },
    ]);
  }

  async releaseSlot(runId: string): Promise<void> {
    await this.#send(() => this.#db.send(new DeleteCommand({ TableName: this.#table, Key: { pk: this.#k("QUEUE"), sk: runId } })));
    const run = await this.getRun(runId);
    if (!run) return; // an unknown Run holds no slot
    await this.#transact([
      { Delete: { TableName: this.#table, Key: { pk: this.#k("SLOT"), sk: runId }, ConditionExpression: "attribute_exists(pk)" } },
      {
        Update: {
          TableName: this.#table,
          Key: { pk: this.#k("SLOTS"), sk: "COUNTER" },
          UpdateExpression: "ADD held :less",
          ExpressionAttributeValues: { ":less": -1 },
        },
      },
      { Update: { TableName: this.#table, Key: this.#repoCounterKey(run.repo), UpdateExpression: "ADD held :less", ExpressionAttributeValues: { ":less": -1 } } },
    ]); // a condition failure means the Run held no slot: nothing to free. ADD, not SET, so a counter never written yet
    // (a Run escalated before any Run took a slot) is no error: the cancelled transaction changes nothing either way.
  }

  async listQueued(): Promise<readonly RunRecord[]> {
    const items = await this.#query(this.#k("QUEUE"));
    items.sort((a, b) => String(a.enqueuedAt).localeCompare(String(b.enqueuedAt)) || Number(a.seq) - Number(b.seq));
    return this.#runsFor(items.map((i) => String(i.sk)));
  }

  async heartbeat(runId: string, now: Date): Promise<void> {
    let first: boolean;
    try {
      const { Attributes } = await this.#send(() => this.#db.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: this.#k("SLOT"), sk: runId },
          UpdateExpression: "SET lastSeenAt = :now, firstHeartbeatAt = if_not_exists(firstHeartbeatAt, :now)",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":now": now.toISOString() },
          ReturnValues: "UPDATED_OLD",
        }),
      ));
      first = Attributes?.firstHeartbeatAt === undefined;
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // a Run with no slot: ignored
      return;
    }
    // Only the first heartbeat writes the Run's record, so a long Run doesn't spend a write per heartbeat on it.
    if (!first) return;
    await this.#send(() => this.#db.send(
      new UpdateCommand({
        TableName: this.#table,
        Key: { pk: this.#k(`RUN#${runId}`), sk: "RUN" },
        UpdateExpression: "SET runnerStartedAt = if_not_exists(runnerStartedAt, :now)",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":now": now.toISOString() },
      }),
    ));
  }

  async listRunning(): Promise<readonly RunningRun[]> {
    const items = await this.#query(this.#k("SLOT"));
    const runs = await this.#runsFor(items.map((i) => String(i.sk)));
    return runs.map((run, i) => ({ run, lastSeenAt: new Date(String(items[i]!.lastSeenAt)) }));
  }

  async recordOutcome(record: RunOutcomeRecord): Promise<boolean> {
    const values: Record<string, unknown> = {
      ":outcome": record.outcome,
      ":finishedAt": record.finishedAt.toISOString(),
      ":durationMs": record.finishedAt.getTime() - record.startedAt.getTime(),
    };
    const sets = ["outcome = :outcome", "finishedAt = :finishedAt", "durationMs = :durationMs"];
    if (record.prUrl !== undefined) {
      sets.push("prUrl = :prUrl");
      values[":prUrl"] = record.prUrl;
    }
    if (record.bundle !== undefined) {
      sets.push("bundle = :bundle");
      values[":bundle"] = { ...record.bundle };
    }
    try {
      await this.#send(() => this.#db.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: this.#k(`RUN#${record.runId}`), sk: "RUN" },
          UpdateExpression: `SET ${sets.join(", ")}`,
          // Only a known Run, and only once: the first outcome is the one kept.
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(outcome)",
          ExpressionAttributeValues: values,
        }),
      ));
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async getLedgerRecord(runId: string): Promise<LedgerRecord | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: { pk: this.#k(`RUN#${runId}`), sk: "RUN" }, ConsistentRead: true }));
    if (!Item) return undefined;
    const item = Item as RunItem;
    return {
      ...toRunRecord(item),
      ...(item.outcome === undefined ? {} : { outcome: item.outcome }),
      ...(item.prUrl === undefined ? {} : { prUrl: item.prUrl }),
      ...(item.bundle === undefined ? {} : { bundle: item.bundle }),
      ...(item.finishedAt === undefined ? {} : { finishedAt: new Date(item.finishedAt) }),
      ...(item.durationMs === undefined ? {} : { durationMs: Number(item.durationMs) }),
      ...(item.slotAcquiredAt === undefined ? {} : { slotAcquiredAt: new Date(item.slotAcquiredAt) }),
      ...(item.runnerStartedAt === undefined ? {} : { runnerStartedAt: new Date(item.runnerStartedAt) }),
    };
  }

  async pollFrom(): Promise<Date | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: { pk: this.#k("POLL"), sk: "CURSOR" }, ConsistentRead: true }));
    return Item?.from === undefined ? undefined : new Date(Item.from);
  }

  async advancePollFrom(at: Date): Promise<void> {
    try {
      // ISO timestamps in one format compare correctly as strings.
      await this.#send(() => this.#db.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: this.#k("POLL"), sk: "CURSOR" },
          UpdateExpression: "SET #from = :at",
          ConditionExpression: "attribute_not_exists(#from) OR #from < :at",
          ExpressionAttributeNames: { "#from": "from" },
          ExpressionAttributeValues: { ":at": at.toISOString() },
        }),
      ));
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // already at or past `at`
    }
  }

  async enqueueMerge(entry: MergeLaneEntry, now: Date): Promise<void> {
    await this.#send(() => this.#db.send(
      new UpdateCommand({
        TableName: this.#table,
        Key: { pk: this.#laneKey(entry.repo), sk: `ENTRY#${entry.ticket}` },
        // `order` is set once, so an entry updated in place keeps its position.
        // Enqueueing makes the entry ready again if it was away in a rework round, or waiting (ADR-0010).
        UpdateExpression: "SET #order = if_not_exists(#order, :order), entry = :entry, #state = :ready, #since = :now",
        ExpressionAttributeNames: { "#order": "order", "#state": "state", "#since": "since" },
        ExpressionAttributeValues: { ":order": `${now.toISOString()}#${String(entry.ticket).padStart(10, "0")}`, ":entry": { ...entry }, ":ready": "ready", ":now": now.toISOString() },
      }),
    ));
    await this.#send(() => this.#db.send(new PutCommand({ TableName: this.#table, Item: { pk: this.#k("LANES"), sk: entry.repo } })));
  }

  async takeMergeTurn(repo: string, now: Date): Promise<MergeTurn | undefined> {
    const items = await this.#query(this.#laneKey(repo));
    if (items.some((i) => i.sk === "TURN")) return undefined;
    const entries = laneEntries(items);
    const next = entries.find((e, n) => e.state === "ready" || (e.state === "waiting" && !entries.slice(0, n).some((o) => o.state === "away")));
    if (!next) return undefined;
    const oldest = next.item;
    const entry = oldest.entry as MergeLaneEntry;
    const id = `turn-${randomUUID()}`;
    const result = await this.#transact([
      {
        Put: {
          TableName: this.#table,
          Item: { pk: this.#laneKey(repo), sk: "TURN", id, ticket: entry.ticket, since: now.toISOString(), entry },
          ConditionExpression: "attribute_not_exists(pk)", // at most one turn per repo
        },
      },
      { ConditionCheck: { TableName: this.#table, Key: { pk: this.#laneKey(repo), sk: oldest.sk }, ConditionExpression: "attribute_exists(pk)" } },
    ]);
    return result === "ok" ? { id, entry, since: now } : undefined;
  }

  async mergeTurn(repo: string): Promise<MergeTurn | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: { pk: this.#laneKey(repo), sk: "TURN" }, ConsistentRead: true }));
    if (!Item) return undefined;
    // The entry may have been updated in place since the turn was taken; the ENTRY item is the current one.
    const { Item: current } = await this.#db.send(
      new GetCommand({ TableName: this.#table, Key: { pk: this.#laneKey(repo), sk: `ENTRY#${Item.ticket}` }, ConsistentRead: true }),
    );
    const entry = (current?.entry ?? Item.entry) as MergeLaneEntry;
    return { id: String(Item.id), entry: { ...entry, ticket: Number(entry.ticket), pr: Number(entry.pr) }, since: new Date(String(Item.since)), ...(Item.runId === undefined ? {} : { runId: String(Item.runId) }) };
  }

  async listMergeLane(repo: string): Promise<readonly LaneEntry[]> {
    return laneEntries(await this.#query(this.#laneKey(repo))).map(({ item, state }) => {
      const entry = item.entry as MergeLaneEntry;
      // An entry written before ADR-0010 has no `since`: it was enqueued when its `order` says.
      const since = new Date(String(item.since ?? String(item.order).split("#")[0]));
      return { entry: { ...entry, ticket: Number(entry.ticket), pr: Number(entry.pr) }, state, since };
    });
  }

  async leaveMergeLane(repo: string, ticket: number): Promise<boolean> {
    const result = await this.#transact([
      {
        ConditionCheck: {
          TableName: this.#table,
          Key: { pk: this.#laneKey(repo), sk: "TURN" },
          ConditionExpression: "attribute_not_exists(pk) OR ticket <> :t", // a turn's end decides about its own entry
          ExpressionAttributeValues: { ":t": ticket },
        },
      },
      { Delete: { TableName: this.#table, Key: { pk: this.#laneKey(repo), sk: `ENTRY#${ticket}` }, ConditionExpression: "attribute_exists(pk)" } },
    ]);
    return result === "ok";
  }

  async setMergeTurnRun(repo: string, ticket: number, runId: string): Promise<void> {
    try {
      await this.#send(() => this.#db.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { pk: this.#laneKey(repo), sk: "TURN" },
          UpdateExpression: "SET runId = :run",
          ConditionExpression: "ticket = :t",
          ExpressionAttributeValues: { ":run": runId, ":t": ticket },
        }),
      ));
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // `ticket` doesn't hold the turn
    }
  }

  async endMergeTurn(repo: string, ticket: number, end: TurnEnd, now: Date): Promise<void> {
    const turn = { Delete: { TableName: this.#table, Key: { pk: this.#laneKey(repo), sk: "TURN" }, ConditionExpression: "ticket = :t", ExpressionAttributeValues: { ":t": ticket } } };
    const key = { pk: this.#laneKey(repo), sk: `ENTRY#${ticket}` };
    const stay = end === "stay";
    const entry =
      end === "leave"
        ? { Delete: { TableName: this.#table, Key: key } }
        : {
            Update: {
              TableName: this.#table,
              Key: key,
              UpdateExpression: stay ? "SET #state = :state" : "SET #state = :state, #since = :now",
              ConditionExpression: "attribute_exists(pk)", // never creates an entry
              ExpressionAttributeNames: stay ? { "#state": "state" } : { "#state": "state", "#since": "since" },
              ExpressionAttributeValues: stay ? { ":state": "ready" } : { ":state": end, ":now": now.toISOString() },
            },
          };
    // The turn's condition failing means `ticket` doesn't hold it: nothing to do. The entry's failing means the entry
    // is gone, so only the turn is freed.
    if ((await this.#transact([turn, entry])) === 1) await this.#transact([turn]);
  }

  async listMergeLanes(): Promise<readonly string[]> {
    const repos = (await this.#query(this.#k("LANES"))).map((i) => String(i.sk));
    const active: string[] = [];
    for (const repo of repos) if ((await this.#query(this.#laneKey(repo))).length > 0) active.push(repo);
    return active;
  }

  async writeBudget(): Promise<WriteBudgetState | undefined> {
    return (await this.#getWrites()).state;
  }

  /** A consistent read of the item, then one Put conditional on its version, retried if another caller got there first. */
  async reserveWrite(now: Date, policy: WritePolicy): Promise<WriteReservation> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { state, version } = await this.#getWrites();
      const { reservation, next } = reserveWrite(state, now, policy);
      if (!next) return reservation;
      try {
        await this.#send(() => this.#db.send(
          new PutCommand({
            TableName: this.#table,
            Item: { ...this.#writesKey(), ...writesItem(next), version: version + 1 },
            ConditionExpression: "attribute_not_exists(pk) OR version = :v",
            ExpressionAttributeValues: { ":v": version },
          }),
        ));
        return reservation;
      } catch (err) {
        if (!isConditionFailure(err)) throw err;
      }
    }
    throw new Error("reserveWrite: too much contention");
  }

  async pushBackWrites(until: Date): Promise<void> {
    try {
      await this.#send(() => this.#db.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: this.#writesKey(),
          // The version moves too, so a reservation that read the old send time fails its condition and reads again.
          UpdateExpression: "SET nextSendAt = :until, buckets = if_not_exists(buckets, :none), version = if_not_exists(version, :zero) + :one",
          ConditionExpression: "attribute_not_exists(nextSendAt) OR nextSendAt < :until",
          ExpressionAttributeValues: { ":until": until.getTime(), ":none": [], ":zero": 0, ":one": 1 },
        }),
      ));
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // already pushed out at least as far
    }
  }

  async #getWrites(): Promise<{ state?: WriteBudgetState; version: number }> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: this.#writesKey(), ConsistentRead: true }));
    if (!Item) return { version: 0 };
    return {
      state: {
        nextSendAt: new Date(Number(Item.nextSendAt)),
        buckets: ((Item.buckets ?? []) as { start: number; used: number }[]).map((b) => ({ start: new Date(Number(b.start)), used: Number(b.used) })),
      },
      version: Number(Item.version ?? 0),
    };
  }

  /** The one write-budget item per GitHub App identity. */
  #writesKey(): { pk: string; sk: string } {
    return { pk: this.#k("GITHUB_WRITES"), sk: `APP#${this.#appId}` };
  }

  async release(runId: string, now: Date): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) return;
    // A failed condition (index 0) means the Claim is another Run's, or already freed: nothing to do.
    await this.#transact([
      {
        Update: {
          TableName: this.#table,
          Key: this.#ticketKey(run),
          UpdateExpression: "REMOVE activeRunId SET version = version + :one",
          ConditionExpression: "activeRunId = :run", // never frees another Run's Claim
          ExpressionAttributeValues: { ":run": runId, ":one": 1 },
        },
      },
      { Put: { TableName: this.#table, Item: { ...this.#idleKey(run), repo: run.repo, ticket: run.ticket, runId, since: now.toISOString() } } },
    ]);
  }

  async listIdleTickets(): Promise<readonly IdleTicket[]> {
    const items = await this.#query(this.#k("IDLE"));
    return items.map((i) => ({ repo: String(i.repo), ticket: Number(i.ticket), runId: String(i.runId), since: new Date(String(i.since)) }));
  }

  async forgetIdleTicket(ticket: TicketRef, runId: string): Promise<void> {
    try {
      await this.#send(() => this.#db.send(
        new DeleteCommand({ TableName: this.#table, Key: this.#idleKey(ticket), ConditionExpression: "runId = :run", ExpressionAttributeValues: { ":run": runId } }),
      ));
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // a newer release, or already gone
    }
  }

  // --- helpers ---

  #k(key: string): string {
    return `${this.#p}${key}`;
  }

  #laneKey(repo: string): string {
    return this.#k(`LANE#${repo}`);
  }

  /** The count of slots one repo's Runs hold, next to the global counter. */
  #repoCounterKey(repo: string): { pk: string; sk: string } {
    return { pk: this.#k("SLOTS"), sk: `REPO#${repo}` };
  }

  #idleKey(t: TicketRef): { pk: string; sk: string } {
    return { pk: this.#k("IDLE"), sk: `${t.repo}#${t.ticket}` };
  }

  /** A Claim's transaction deletes the Ticket's idle record, if any: it has a Run again (#38). */
  #deleteIdle(t: TicketRef) {
    return { Delete: { TableName: this.#table, Key: this.#idleKey(t) } };
  }

  #ticketKey(t: TicketRef): { pk: string; sk: string } {
    return { pk: this.#k(`TICKET#${t.repo}#${t.ticket}`), sk: "TICKET" };
  }

  async #getTicket(t: TicketRef): Promise<TicketItem | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: this.#ticketKey(t), ConsistentRead: true }));
    return Item as TicketItem | undefined;
  }

  /** Replaces the Ticket item, conditional on it not having changed since `current` was read. */
  #putTicket(t: TicketRef, current: TicketItem | undefined, next: { activeRunId: string; pending: Trigger[] } & RunCounts) {
    const version = current?.version;
    return {
      Put: {
        TableName: this.#table,
        Item: { ...this.#ticketKey(t), ...next, version: (version ?? 0) + 1 },
        ...(version === undefined
          ? { ConditionExpression: "attribute_not_exists(pk)" }
          : { ConditionExpression: "version = :v", ExpressionAttributeValues: { ":v": version } }),
      },
    };
  }

  #putRun(run: RunRecord) {
    const item: RunItem = { ...run, triggers: [...run.triggers], startedAt: run.startedAt.toISOString() };
    return { Put: { TableName: this.#table, Item: { pk: this.#k(`RUN#${run.runId}`), sk: "RUN", ...item }, ConditionExpression: "attribute_not_exists(pk)" } };
  }

  /**
   * The new Run's QUEUE item, in its Claim's transaction (ADR-0016): a Claimed Run is queued until it takes a slot, so
   * a core that crashes before asking for one leaves it where startQueued finds it. Its ID is new, so it can't exist.
   */
  #putQueued(runId: string, now: Date, seq: number) {
    return { Put: { TableName: this.#table, Item: { pk: this.#k("QUEUE"), sk: runId, enqueuedAt: now.toISOString(), seq } } };
  }

  /** A Run the merge lane caused (every Trigger says so) counts toward the lane's count; any other, the Ticket's. */
  #newRun(triggers: readonly Trigger[], counts: RunCounts, now: Date): RunRecord {
    const latest = triggers[triggers.length - 1]!;
    const lane = triggers.every((t) => t.laneRun);
    return {
      runId: `run-${randomUUID()}`,
      repo: latest.repo,
      ticket: latest.ticket,
      task: latest.task,
      triggers: [...triggers],
      startedAt: now,
      runNumber: counts.runCount + (lane ? 0 : 1),
      ...(lane ? { laneRunNumber: counts.laneRunCount + 1 } : {}),
    };
  }

  /**
   * Runs a transaction, retrying it while it loses a race with another transaction on the same items (#send).
   * Returns "ok", or the index of the first item whose condition failed.
   */
  async #transact(items: NonNullable<TransactWriteCommandInput["TransactItems"]>): Promise<"ok" | number> {
    try {
      await this.#send(() => this.#db.send(new TransactWriteCommand({ TransactItems: items })));
      return "ok";
    } catch (err) {
      const failed = err instanceof TransactionCanceledException ? (err.CancellationReasons ?? []).findIndex((r) => r.Code === "ConditionalCheckFailed") : -1;
      if (failed >= 0) return failed;
      throw err;
    }
  }

  /**
   * Sends one request (`send`), retried with jittered backoff while it meets another Lambda's transaction: a single-item write
   * rejected with TransactionConflictException, or a transaction cancelled for a TransactionConflict and no failed
   * condition. Either was rejected whole, so sending it again can't apply it twice (ADR-0015).
   */
  async #send<Output>(send: () => Promise<Output>): Promise<Output> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (err) {
        if (attempt >= CONFLICT_ATTEMPTS || !isTransactionConflict(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, this.#conflictDelay(attempt - 1)));
      }
    }
  }

  async #nextQueueSeq(): Promise<number> {
    const { Attributes } = await this.#send(() => this.#db.send(
      new UpdateCommand({
        TableName: this.#table,
        Key: { pk: this.#k("SLOTS"), sk: "QUEUESEQ" },
        UpdateExpression: "ADD seq :one",
        ExpressionAttributeValues: { ":one": 1 },
        ReturnValues: "UPDATED_NEW",
      }),
    ));
    return Number(Attributes?.seq);
  }

  async #query(pk: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(
        new QueryCommand({
          TableName: this.#table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": pk },
          ConsistentRead: true,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }

  async #runsFor(runIds: readonly string[]): Promise<RunRecord[]> {
    const runs: RunRecord[] = [];
    for (const runId of runIds) {
      const run = await this.getRun(runId);
      if (!run) throw new Error(`Ledger lists unknown Run ${runId}`);
      runs.push(run);
    }
    return runs;
  }
}

function toRunRecord(item: RunItem): RunRecord {
  return {
    runId: item.runId,
    repo: item.repo,
    ticket: Number(item.ticket),
    task: item.task,
    triggers: item.triggers,
    startedAt: new Date(item.startedAt),
    runNumber: Number(item.runNumber),
    ...(item.laneRunNumber === undefined ? {} : { laneRunNumber: Number(item.laneRunNumber) }),
  };
}

interface RunCounts {
  readonly runCount: number;
  readonly laneRunCount: number;
}

/** A Ticket item's counts; an item written before ADR-0010 has no lane count, which is 0. */
function countsOf(ticket: TicketItem | undefined): RunCounts {
  return { runCount: Number(ticket?.runCount ?? 0), laneRunCount: Number(ticket?.laneRunCount ?? 0) };
}

/** The Ticket's counts once `run` is claimed. */
function countsAfter(run: RunRecord, before: RunCounts): RunCounts {
  return { runCount: run.runNumber, laneRunCount: run.laneRunNumber ?? before.laneRunCount };
}

/** A lane's ENTRY items, oldest first, each with its state (an entry written before ADR-0010 has none: ready). */
function laneEntries(items: readonly Record<string, unknown>[]): { item: Record<string, unknown>; state: LaneEntryState }[] {
  return items
    .filter((i) => String(i.sk).startsWith("ENTRY#"))
    .sort((a, b) => String(a.order).localeCompare(String(b.order)))
    .map((item) => ({ item, state: item.state === "away" || item.state === "waiting" ? item.state : "ready" }));
}

/** The write-budget item's attributes; times are epoch milliseconds, so the send-time condition compares numbers. */
function writesItem(state: WriteBudgetState): { nextSendAt: number; buckets: { start: number; used: number }[] } {
  return { nextSendAt: state.nextSendAt.getTime(), buckets: state.buckets.map((b) => ({ start: b.start.getTime(), used: b.used })) };
}

/** Rejected for meeting another transaction, with no condition failed: nothing was written, and a resend may succeed. */
function isTransactionConflict(err: unknown): boolean {
  if (err instanceof TransactionCanceledException) {
    const reasons = err.CancellationReasons ?? [];
    return reasons.some((r) => r.Code === "TransactionConflict") && !reasons.some((r) => r.Code === "ConditionalCheckFailed");
  }
  return err instanceof Error && err.name === "TransactionConflictException";
}

function isConditionFailure(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}
