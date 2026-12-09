// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Ledger contract against the DynamoDB adapter. Opt-in: set SF_LEDGER_CONTRACT_TABLE to run it.
//   DynamoDB Local or AWS Emulator: also set SF_LEDGER_CONTRACT_ENDPOINT (e.g. http://127.0.0.1:8000); the table is
//     created if missing, and static dummy credentials are used, so no AWS account is touched.
//   A dev table in AWS: leave the endpoint unset; credentials come from your own AWS_PROFILE. Never point it at the
//     deployed factory's table. Each test writes under its own key prefix, so runs never see each other's items.
import { randomUUID } from "node:crypto";
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, ResourceNotFoundException } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { DynamoDbLedger } from "../../src/adapters/dynamodb-ledger.js";
import { describeLedgerContract } from "./ledger.contract.js";

const table = process.env.SF_LEDGER_CONTRACT_TABLE;
const endpoint = process.env.SF_LEDGER_CONTRACT_ENDPOINT;
const region = process.env.SF_LEDGER_CONTRACT_REGION ?? "us-west-2";

if (!table) {
  describe.skip("Ledger contract: DynamoDbLedger (set SF_LEDGER_CONTRACT_TABLE to run)", () => {
    it("is opt-in", () => {});
  });
} else {
  const client = new DynamoDBClient({
    region,
    ...(endpoint ? { endpoint, credentials: { accessKeyId: "local", secretAccessKey: "local" } } : {}),
  });
  let ready: Promise<void> | undefined;
  const ensureLocalTable = async () => {
    if (!endpoint) return;
    try {
      await client.send(new DescribeTableCommand({ TableName: table }));
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) throw err;
      await client.send(
        new CreateTableCommand({
          TableName: table,
          BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: [
            { AttributeName: "pk", AttributeType: "S" },
            { AttributeName: "sk", AttributeType: "S" },
          ],
          KeySchema: [
            { AttributeName: "pk", KeyType: "HASH" },
            { AttributeName: "sk", KeyType: "RANGE" },
          ],
        }),
      );
    }
  };

  describeLedgerContract("DynamoDbLedger", async () => {
    ready ??= ensureLocalTable();
    await ready;
    return new DynamoDbLedger({ client, tableName: table, keyPrefix: `contract-${randomUUID()}#` });
  });

  describe("DynamoDbLedger: items written before ADR-0010", () => {
    const REPO = "factory-org/target";
    const T0 = new Date("2026-12-01T12:00:00Z");

    it("reads a lane entry with no state as ready since its order, and a Ticket with no lane count as 0", async () => {
      ready ??= ensureLocalTable();
      await ready;
      const prefix = `contract-${randomUUID()}#`;
      const db = DynamoDBDocumentClient.from(client);
      const entry = { repo: REPO, ticket: 7, pr: 1007, headSha: "head-7" };
      await db.send(new PutCommand({ TableName: table, Item: { pk: `${prefix}LANE#${REPO}`, sk: "ENTRY#7", order: `${T0.toISOString()}#0000000007`, entry } }));
      await db.send(new PutCommand({ TableName: table, Item: { pk: `${prefix}LANES`, sk: REPO } }));
      await db.send(new PutCommand({ TableName: table, Item: { pk: `${prefix}TICKET#${REPO}#7`, sk: "TICKET", pending: [], runCount: 4, version: 3 } }));
      const ledger = new DynamoDbLedger({ client, tableName: table, keyPrefix: prefix });

      expect(await ledger.listMergeLane(REPO)).toEqual([{ entry, state: "ready", since: T0 }]);
      expect((await ledger.takeMergeTurn(REPO, new Date(T0.getTime() + 1_000)))?.entry).toEqual(entry);
      const lane = await ledger.claim({ id: `old-${randomUUID()}`, repo: REPO, ticket: 7, task: "verify", laneRun: true }, T0);
      expect(lane).toMatchObject({ outcome: "claimed", run: { runNumber: 4, laneRunNumber: 1 } });
    });
  });
}
