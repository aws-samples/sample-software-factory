// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// #34: DynamoDB transaction conflicts in the Ledger adapter. In load test a4, a core Lambda's acquireSlot lost a race
// with another Lambda's slot transaction on the same queue item and threw TransactionConflictException ("Transaction is
// ongoing for the item"), which the SDK doesn't retry. The adapter retries both kinds of conflict briefly, and never a
// condition that failed: that is an answer, which the callers act on.
import { DynamoDBClient, TransactionCanceledException, TransactionConflictException } from "@aws-sdk/client-dynamodb";
import { describe, expect, it } from "vitest";
import { CONFLICT_ATTEMPTS, conflictBackoffMs, DynamoDbLedger } from "../../src/adapters/dynamodb-ledger.js";

const TABLE = "ledger";
const REPO = "factory-org/target";
const RUN = { runId: "run-1", repo: REPO, ticket: 42, task: "implement", triggers: [], startedAt: "2026-12-01T12:00:00.000Z", runNumber: 1 };

interface Call {
  readonly command: string;
  readonly input: Record<string, unknown>;
}

/**
 * A DynamoDB client whose every request is answered by `answer`, in place of the service: a stub short-circuits the
 * middleware stack before anything is signed or sent. It sees the Document client's input, unmarshalled.
 */
function stubbed(answer: (call: Call, calls: readonly Call[]) => Record<string, unknown> | undefined) {
  const calls: Call[] = [];
  const client = new DynamoDBClient({ region: "us-west-2", credentials: { accessKeyId: "test", secretAccessKey: "test" } });
  client.middlewareStack.add(
    (_next, context) => async (args) => {
      const call = { command: String(context.commandName).replace(/Command$/, ""), input: args.input as Record<string, unknown> };
      calls.push(call);
      return { output: { $metadata: {}, ...answer(call, calls) }, response: {} };
    },
    { step: "initialize", priority: "high", name: "stubDynamoDB" },
  );
  const ledger = new DynamoDbLedger({ client, tableName: TABLE, conflictRetryDelayMs: () => 0 });
  return { ledger, calls };
}

const conflict = () => new TransactionConflictException({ message: "Transaction is ongoing for the item", $metadata: {} });
const cancelled = (...codes: string[]) =>
  new TransactionCanceledException({ message: `Transaction cancelled, please refer cancellation reasons for specific reasons [${codes.join(", ")}]`, $metadata: {}, CancellationReasons: codes.map((Code) => ({ Code })) });

/** Answers a read of the Run's record; anything else succeeds with no data. */
function runItem(call: Call): Record<string, unknown> | undefined {
  const key = call.input.Key as { pk?: string; sk?: string } | undefined;
  if (call.command === "GetItem" && key?.pk === "RUN#run-1") return { Item: { pk: "RUN#run-1", sk: "RUN", ...RUN } };
  if (call.command === "UpdateItem" && key?.sk === "QUEUESEQ") return { Attributes: { seq: 7 } };
  return undefined;
}

const count = (calls: readonly Call[], command: string) => calls.filter((c) => c.command === command).length;

describe("the DynamoDB Ledger under transaction conflicts (#34)", () => {
  it("retries a slot release whose transaction conflicts once, and frees the slot", async () => {
    const { ledger, calls } = stubbed((call, all) => {
      if (call.command === "TransactWriteItems" && count(all, "TransactWriteItems") === 1) throw cancelled("None", "TransactionConflict", "None");
      return runItem(call);
    });

    await ledger.releaseSlot("run-1");

    expect(count(calls, "TransactWriteItems")).toBe(2);
  });

  it(`gives up on a slot release that conflicts every time, after ${CONFLICT_ATTEMPTS} attempts`, async () => {
    const { ledger, calls } = stubbed((call) => {
      if (call.command === "TransactWriteItems") throw cancelled("None", "TransactionConflict", "None");
      return runItem(call);
    });

    await expect(ledger.releaseSlot("run-1")).rejects.toBeInstanceOf(TransactionCanceledException);
    expect(count(calls, "TransactWriteItems")).toBe(CONFLICT_ATTEMPTS);
  });

  it("retries a single-item write that meets another Lambda's transaction (a4's acquireSlot), and queues the Run", async () => {
    const queueWrites = (all: readonly Call[]) => all.filter((c) => JSON.stringify(c.input).includes('"enqueuedAt"'));
    const { ledger, calls } = stubbed((call, all) => {
      // The slot transaction fails on the full counter; the queue write then meets a transaction on the queue item.
      if (call.command === "TransactWriteItems" && count(all, "TransactWriteItems") === 1) throw cancelled("None", "ConditionalCheckFailed", "None", "None", "None");
      if (queueWrites(all).length === 1 && queueWrites([call]).length === 1) throw call.command === "PutItem" ? conflict() : cancelled("None", "TransactionConflict");
      return runItem(call);
    });

    await expect(ledger.acquireSlot("run-1", 20, new Date("2026-12-01T12:01:00Z"))).resolves.toBe("queued");
    expect(queueWrites(calls)).toHaveLength(2); // the queue write, retried once
  });

  it(`gives up on a single-item write that conflicts every time, after ${CONFLICT_ATTEMPTS} attempts`, async () => {
    const { ledger, calls } = stubbed((call) => {
      if (call.command === "DeleteItem" && (call.input.Key as { pk: string }).pk === "IDLE") throw conflict();
      return runItem(call);
    });

    await expect(ledger.forgetIdleTicket({ repo: REPO, ticket: 42 }, "run-1")).rejects.toBeInstanceOf(TransactionConflictException);
    expect(count(calls, "DeleteItem")).toBe(CONFLICT_ATTEMPTS);
  });

  it("never retries a condition that failed, even alongside a conflict: it is the answer", async () => {
    const { ledger, calls } = stubbed((call) => {
      if (call.command === "TransactWriteItems" && JSON.stringify(call.input).includes('"SLOT"') && !JSON.stringify(call.input).includes('"enqueuedAt"')) {
        throw cancelled("ConditionalCheckFailed", "TransactionConflict", "None", "None", "None");
      }
      return runItem(call);
    });

    await expect(ledger.acquireSlot("run-1", 20, new Date("2026-12-01T12:01:00Z"))).resolves.toBe("held");
    expect(count(calls, "TransactWriteItems")).toBe(1);
  });

  it("queues a Run that found every slot taken only if it still holds none, so a resend or a race never queues a running Run", async () => {
    const { ledger, calls } = stubbed((call, all) => {
      if (call.command === "TransactWriteItems" && count(all, "TransactWriteItems") === 1) throw cancelled("None", "ConditionalCheckFailed", "None", "None", "None");
      // Another Lambda gave the Run its slot meanwhile: the queue write's check on the slot item fails.
      if (call.command === "TransactWriteItems") throw cancelled("ConditionalCheckFailed", "None");
      return runItem(call);
    });

    await expect(ledger.acquireSlot("run-1", 20, new Date("2026-12-01T12:01:00Z"))).resolves.toBe("queued");
    const queueWrite = calls.at(-1)!;
    expect(queueWrite.command).toBe("TransactWriteItems");
    expect(queueWrite.input.TransactItems).toEqual([
      { ConditionCheck: expect.objectContaining({ Key: { pk: "SLOT", sk: "run-1" }, ConditionExpression: "attribute_not_exists(pk)" }) },
      { Put: expect.objectContaining({ Item: expect.objectContaining({ pk: "QUEUE", sk: "run-1" }), ConditionExpression: "attribute_not_exists(pk)" }) },
    ]);
  });

  it("backs off with full jitter, within about 2 s over every attempt", () => {
    const worst = Array.from({ length: CONFLICT_ATTEMPTS - 1 }, (_, retry) => conflictBackoffMs(retry, () => 0.999_999));
    expect(worst.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2_600);
    expect(worst[0]).toBeGreaterThan(0);
    expect(conflictBackoffMs(3, () => 0)).toBe(0);
  });
});
