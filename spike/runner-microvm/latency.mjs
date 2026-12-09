#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Start-from-snapshot latency for the Runner spike (#2), using the SDK so CLI start-up (~0.65 s a call) stays out of
// the numbers. n sequential cycles of RunMicrovm -> RUNNING -> first agentd response -> TerminateMicrovm.
//   SPIKE_PROFILE=<your profile> SPIKE_REGION=us-west-2 node latency.mjs <n> [--vpc] [--image name]
import { appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";
import { fromIni } from "@aws-sdk/credential-providers";

const { SPIKE_PROFILE: profile, SPIKE_REGION: region } = process.env;
if (!profile || !region) throw new Error("Set SPIKE_PROFILE and SPIKE_REGION.");
const credentials = fromIni({ profile });
const mvm = new LambdaMicrovmsClient({ region, credentials });
const cfn = new CloudFormationClient({ region, credentials });

const args = process.argv.slice(2);
const n = Number(args.find((a) => /^\d+$/.test(a)) ?? 5);
const nat = args.includes("--nat");
const vpc = args.includes("--vpc") || nat;
const egressName = nat ? "vpc-nat" : vpc ? "vpc-eip" : "internet";
const imageName = args.includes("--image") ? args[args.indexOf("--image") + 1] : "runner-spike-ref";

const outputs = Object.fromEntries(
  (await cfn.send(new DescribeStacksCommand({ StackName: "RunnerSpike" }))).Stacks[0].Outputs.map((o) => [o.OutputKey, o.OutputValue]),
);
const account = outputs.BuildRoleArn.split(":")[4];
const imageIdentifier = `arn:aws:lambda:${region}:${account}:microvm-image:${imageName}`;
const managed = (k) => `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:${k}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

const rows = [];
for (let i = 0; i < n; i++) {
  const t0 = now();
  const run = await mvm.send(
    new RunMicrovmCommand({
      imageIdentifier,
      ingressNetworkConnectors: [managed("HTTP_INGRESS")],
      egressNetworkConnectors: [nat ? outputs.EgressConnectorNatArn : vpc ? outputs.EgressConnectorArn : managed("INTERNET_EGRESS")],
      executionRoleArn: outputs.ExecutionRoleArn,
      idlePolicy: { autoResumeEnabled: false, maxIdleDurationSeconds: 600, suspendedDurationSeconds: 0 },
      maximumDurationInSeconds: 900,
    }),
  );
  const tApi = now();
  const id = run.microvmId;
  try {
    let state = run.state;
    while (state !== "RUNNING") {
      await sleep(100);
      state = (await mvm.send(new GetMicrovmCommand({ microvmIdentifier: id }))).state;
      if (state?.startsWith("TERMINAT")) throw new Error(`${id} ${state}`);
    }
    const tRunning = now();
    const { authToken } = await mvm.send(new CreateMicrovmAuthTokenCommand({ microvmIdentifier: id, expirationInMinutes: 15, allowedPorts: [{ port: 8080 }] }));
    const token = typeof authToken === "string" ? authToken : authToken["X-aws-proxy-auth"];
    const tToken = now();
    let status = 0;
    for (let k = 0; k < 300 && status !== 200; k++) {
      status = await fetch(`https://${run.endpoint}/health`, { headers: { "X-aws-proxy-auth": token, "X-aws-proxy-port": "8080" } })
        .then((r) => r.status)
        .catch(() => 0);
      if (status !== 200) await sleep(100);
    }
    const tFirst = now();
    const row = {
      kind: "latency-sdk",
      at: new Date().toISOString(),
      egress: egressName,
      microvmId: id,
      runApiMs: Math.round(tApi - t0),
      toRunningMs: Math.round(tRunning - t0),
      tokenMs: Math.round(tToken - tRunning),
      toFirstResponseMs: Math.round(tFirst - t0),
      firstResponseStatus: status,
    };
    rows.push(row);
    appendFileSync(join(dirname(fileURLToPath(import.meta.url)), "results", "measurements.jsonl"), JSON.stringify(row) + "\n");
    console.log(JSON.stringify(row));
  } finally {
    await mvm.send(new TerminateMicrovmCommand({ microvmIdentifier: id })).catch((e) => console.error(`terminate ${id}: ${e}`));
  }
}
const stat = (k) => {
  const v = rows.map((r) => r[k]).sort((a, b) => a - b);
  return { min: v[0], p50: v[Math.floor(v.length / 2)], max: v.at(-1) };
};
const summary = { kind: "latency-sdk-summary", at: new Date().toISOString(), n: rows.length, egress: egressName, runApiMs: stat("runApiMs"), toRunningMs: stat("toRunningMs"), toFirstResponseMs: stat("toFirstResponseMs") };
appendFileSync(join(dirname(fileURLToPath(import.meta.url)), "results", "measurements.jsonl"), JSON.stringify(summary) + "\n");
console.log(JSON.stringify(summary, null, 2));
