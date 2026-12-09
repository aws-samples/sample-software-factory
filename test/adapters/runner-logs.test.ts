// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { describe, expect, it } from "vitest";
import { CloudWatchRunnerLogs } from "../../src/adapters/microvm/runner-logs.js";

function fakeClient(options: { streamExists?: boolean } = {}) {
  const sent: { name: string; input: Record<string, any> }[] = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "CreateLogStreamCommand" && options.streamExists) throw Object.assign(new Error("exists"), { name: "ResourceAlreadyExistsException" });
      return {};
    },
  } as unknown as CloudWatchLogsClient;
  return { client, sent };
}

describe("CloudWatch Runner logs", () => {
  it("writes a finished job's stdout and stderr to the Runner log group, in the Run's own stream", async () => {
    const { client, sent } = fakeClient();
    await new CloudWatchRunnerLogs({ client, logGroupName: "runner-logs", now: () => new Date(1000) }).write("run-1", { phase: "work", exitCode: 2, stdout: "out", stderr: "err" });

    expect(sent.map((s) => s.name)).toEqual(["CreateLogStreamCommand", "PutLogEventsCommand"]);
    expect(sent[0]!.input).toEqual({ logGroupName: "runner-logs", logStreamName: "runs/run-1" });
    const events = sent[1]!.input.logEvents as { timestamp: number; message: string }[];
    expect(sent[1]!.input).toMatchObject({ logGroupName: "runner-logs", logStreamName: "runs/run-1" });
    expect(events.map((e) => JSON.parse(e.message))).toEqual([
      { runId: "run-1", phase: "work", exitCode: 2, stream: "stdout", text: "out" },
      { runId: "run-1", phase: "work", exitCode: 2, stream: "stderr", text: "err" },
    ]);
    expect(events.every((e) => e.timestamp === 1000)).toBe(true);
  });

  it("reuses the Run's stream, and splits output too large for one log event", async () => {
    const { client, sent } = fakeClient({ streamExists: true });
    await new CloudWatchRunnerLogs({ client, logGroupName: "g" }).write("run-2", { phase: "work", exitCode: 0, stdout: "x".repeat(250_000), stderr: "" });
    const events = sent.find((s) => s.name === "PutLogEventsCommand")!.input.logEvents as { message: string }[];
    expect(events.length).toBe(5); // 60,000 characters each; an empty stderr writes nothing
    expect(events.every((e) => Buffer.byteLength(e.message) < 256 * 1024 - 26)).toBe(true);
    expect(events.map((e) => (JSON.parse(e.message) as { text: string }).text).join("")).toBe("x".repeat(250_000));
  });
});

describe("CloudWatch Runner logs, silent jobs", () => {
  it("still records a job with no output, for its exit status", async () => {
    const { client, sent } = fakeClient();
    await new CloudWatchRunnerLogs({ client, logGroupName: "g" }).write("run-3", { phase: "prepare", exitCode: 0, stdout: "", stderr: "" });
    const events = sent.find((s) => s.name === "PutLogEventsCommand")!.input.logEvents as { message: string }[];
    expect(events.map((e) => JSON.parse(e.message))).toEqual([{ runId: "run-3", phase: "prepare", exitCode: 0, stream: "stdout", text: "" }]);
  });
});
