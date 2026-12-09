// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The runner Lambda: the Run workflow's hands on the Lambda MicroVM Runner. It starts each Run's MicroVM, checks on
// it from outside, and collects its results into the Run's artifacts. Its role can run and drive MicroVMs, pass the
// Runner's execution roles and connectors, read and write Run artifacts, and write the Runner log group: no GitHub
// key, no Ledger, no bus.
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { LambdaMicrovmsClient } from "@aws-sdk/client-lambda-microvms";
import { S3Client } from "@aws-sdk/client-s3";
import { S3ArtifactStore } from "../adapters/artifacts.js";
import { SdkMicrovmControl } from "../adapters/microvm/control.js";
import { runnerImageArn } from "../adapters/microvm/images.js";
import { MicrovmRunner, type AgentMode } from "../adapters/microvm/microvm-runner.js";
import { CloudWatchRunnerLogs } from "../adapters/microvm/runner-logs.js";
import { S3PresignedUrls } from "../adapters/presigned-urls.js";
import type { ModelId, Task } from "../core/index.js";

export type RunnerEvent = { readonly action: "start" | "check" | "collect" | "terminate"; readonly runId: string };

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const s3 = new S3Client({});
const microvms = new LambdaMicrovmsClient({});
const cloudwatchLogs = new CloudWatchLogsClient({});

function buildRunner(): MicrovmRunner {
  const bucket = required("ARTIFACTS_BUCKET");
  const region = required("AWS_REGION");
  const roles = JSON.parse(required("EXECUTION_ROLES")) as Record<Task, string>;
  // Each agent Task's application inference profile per model: { task: { model: profile ARN } }.
  const models = JSON.parse(process.env.MODEL_ARNS ?? "{}") as Partial<Record<Task, Partial<Record<ModelId, string>>>>;
  const agent = required("AGENT_MODE") as AgentMode;
  if (agent !== "stub" && agent !== "load-stub" && agent !== "claude-code") throw new Error(`unknown AGENT_MODE ${agent}`);
  return new MicrovmRunner({
    artifacts: new S3ArtifactStore({ client: s3, bucket }),
    urls: new S3PresignedUrls({ client: s3, bucket }),
    control: new SdkMicrovmControl(microvms),
    // Each job's stdout and stderr, as the factory read them from outside, written with this Lambda's own role.
    logs: new CloudWatchRunnerLogs({ client: cloudwatchLogs, logGroupName: required("RUNNER_LOG_GROUP") }),
    config: {
      imageArn: (repo) => runnerImageArn(repo, { region, account: required("ACCOUNT_ID") }),
      executionRoleArn: (task) => {
        const role = roles[task];
        if (!role) throw new Error(`no execution role for ${task}`);
        return role;
      },
      egressConnectorArn: required("EGRESS_CONNECTOR_ARN"),
      ingressConnectorArns: [required("INGRESS_CONNECTOR_ARN")],
      logGroup: required("RUNTIME_LOG_GROUP"),
      agent,
      modelArn: (task, model) => (model ? models[task]?.[model] : undefined),
      region,
    },
  });
}

/** Returns only whether the Run is done: nothing a Runner produced enters Step Functions history. */
export async function handler(event: RunnerEvent): Promise<{ done: boolean }> {
  console.log(JSON.stringify({ action: event.action, runId: event.runId }));
  const runner = buildRunner();
  switch (event.action) {
    case "start":
      await runner.start(event.runId);
      return { done: false };
    case "check":
      return { done: (await runner.check(event.runId)).done };
    case "collect":
      await runner.collect(event.runId);
      return { done: true };
    case "terminate":
      await runner.terminate(event.runId);
      return { done: true };
    default:
      throw new Error(`unknown action ${JSON.stringify((event as { action?: unknown }).action)}`);
  }
}
