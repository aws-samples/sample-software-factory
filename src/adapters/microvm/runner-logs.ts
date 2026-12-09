// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner's stdout and stderr, for debugging a Run (#1, story 51). The factory writes each finished agentd job's
// output to the Runner log group itself, with its own role, from what it already read from outside the Runner. The
// log group is for people: no metric filter or alarm reads it, and nothing in it ever decides a Run.
import { CreateLogStreamCommand, PutLogEventsCommand, type CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";

/** One finished job's output, as agentd reported it to the factory. */
export interface RunnerJobOutput {
  readonly phase: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunnerLogSink {
  write(runId: string, output: RunnerJobOutput): Promise<void>;
}

/** Characters per log event: well under CloudWatch's 256 KB per event, even for multi-byte text. */
const CHUNK = 60_000;

export class CloudWatchRunnerLogs implements RunnerLogSink {
  readonly #client: CloudWatchLogsClient;
  readonly #group: string;
  readonly #now: () => Date;

  constructor(options: { client: CloudWatchLogsClient; logGroupName: string; now?: () => Date }) {
    this.#client = options.client;
    this.#group = options.logGroupName;
    this.#now = options.now ?? (() => new Date());
  }

  async write(runId: string, output: RunnerJobOutput): Promise<void> {
    const stream = `runs/${runId}`;
    try {
      await this.#client.send(new CreateLogStreamCommand({ logGroupName: this.#group, logStreamName: stream }));
    } catch (err) {
      if (!(err instanceof Error && err.name === "ResourceAlreadyExistsException")) throw err;
    }
    const timestamp = this.#now().getTime();
    const logEvents = (["stdout", "stderr"] as const).flatMap((name) => {
      const text = output[name];
      const chunks = Array.from({ length: Math.ceil(text.length / CHUNK) }, (_, i) => text.slice(i * CHUNK, (i + 1) * CHUNK));
      return chunks.map((chunk) => ({ timestamp, message: JSON.stringify({ runId, phase: output.phase, exitCode: output.exitCode, stream: name, text: chunk }) }));
    });
    // A job with no output still gets one entry, for its exit status.
    if (logEvents.length === 0) logEvents.push({ timestamp, message: JSON.stringify({ runId, phase: output.phase, exitCode: output.exitCode, stream: "stdout", text: "" }) });
    await this.#client.send(new PutLogEventsCommand({ logGroupName: this.#group, logStreamName: stream, logEvents }));
  }
}

/** Strips the query (credential, signature, token) from any presigned S3 URL in `text`. */
export function redactPresignedUrls(text: string): string {
  return text.replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']*X-Amz-[^\s"']*/g, "$1?[presigned query redacted]");
}
