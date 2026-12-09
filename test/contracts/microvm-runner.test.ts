// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner contract against real Lambda MicroVMs. Opt-in, needs the deployed factory stack, and costs a few cents:
//   SF_RUNNER_CONTRACT_BUCKET          the factory's Run artifact bucket (the only bucket the Runner's DNS allow-list has)
//   SF_RUNNER_CONTRACT_IMAGE_ARN       a built Runner snapshot image (any Target repo's)
//   SF_RUNNER_CONTRACT_IMAGE_VERSION   its version to start from
//   SF_RUNNER_CONTRACT_ROLES           JSON {task: execution role ARN}, from the stack (or the runner Lambda's EXECUTION_ROLES)
//   SF_RUNNER_CONTRACT_EGRESS_ARN      the stack's egress Network Connector
// Optional: SF_RUNNER_CONTRACT_REGION (default us-west-2), SF_RUNNER_CONTRACT_LOG_GROUP, and for the #13 egress checks:
//   SF_RUNNER_CONTRACT_MODEL_ARNS      JSON {task: {model: inference profile ARN}}, the runner Lambda's MODEL_ARNS
//   SF_RUNNER_CONTRACT_FIREWALL_LOGS   the Runner egress Network Firewall's alert log group
// Credentials come from your own
// AWS_PROFILE; they need what the runner Lambda's role has. The suite's Target repo is local, so its seeds carry their
// full history into the snapshot's checkout.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { LambdaMicrovmsClient } from "@aws-sdk/client-lambda-microvms";
import { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import { S3ArtifactStore, runKey } from "../../src/adapters/artifacts.js";
import { AGENTD_PORT, AgentdClient } from "../../src/adapters/microvm/agentd-client.js";
import { SdkMicrovmControl } from "../../src/adapters/microvm/control.js";
import { MicrovmRunner, RUNNER_STATE_ARTIFACT } from "../../src/adapters/microvm/microvm-runner.js";
import { S3PresignedUrls } from "../../src/adapters/presigned-urls.js";
import { SEED_ARTIFACT, START_ARTIFACT } from "../../src/adapters/workflow-runner.js";
import type { Task } from "../../src/core/ports.js";
import { describeRunnerContract } from "./runner.contract.js";

const env = process.env;
const required = ["SF_RUNNER_CONTRACT_BUCKET", "SF_RUNNER_CONTRACT_IMAGE_ARN", "SF_RUNNER_CONTRACT_IMAGE_VERSION", "SF_RUNNER_CONTRACT_ROLES", "SF_RUNNER_CONTRACT_EGRESS_ARN"];
const missing = required.filter((k) => !env[k]);

if (missing.length > 0) {
  describe.skip(`Runner contract: Lambda MicroVM Runner on AWS (set ${required.join(", ")} to run)`, () => {
    it("is opt-in", () => {});
  });
} else {
  vi.setConfig({ testTimeout: 15 * 60_000, hookTimeout: 60_000 });
  const region = env.SF_RUNNER_CONTRACT_REGION ?? "us-west-2";
  const s3 = new S3Client({ region });
  const bucket = env.SF_RUNNER_CONTRACT_BUCKET!;
  const artifacts = new S3ArtifactStore({ client: s3, bucket });
  const control = new SdkMicrovmControl(new LambdaMicrovmsClient({ region }));
  const roles = JSON.parse(env.SF_RUNNER_CONTRACT_ROLES!) as Record<Task, string>;
  const models = JSON.parse(env.SF_RUNNER_CONTRACT_MODEL_ARNS ?? "{}") as Partial<Record<Task, Record<string, string>>>;
  const profileFor = (task: Task) => Object.values(models[task] ?? {})[0];
  const backend = new MicrovmRunner({
    artifacts,
    urls: new S3PresignedUrls({ client: s3, bucket }),
    control,
    config: {
      imageArn: () => env.SF_RUNNER_CONTRACT_IMAGE_ARN!,
      executionRoleArn: (task) => roles[task],
      egressConnectorArn: env.SF_RUNNER_CONTRACT_EGRESS_ARN!,
      ingressConnectorArns: [`arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:HTTP_INGRESS`],
      ...(env.SF_RUNNER_CONTRACT_LOG_GROUP ? { logGroup: env.SF_RUNNER_CONTRACT_LOG_GROUP } : {}),
      agent: "stub",
    },
  });

  describeRunnerContract("Lambda MicroVM Runner on AWS", async () => ({
    artifacts,
    backend,
    runsChecks: true,
    pollMs: 3000,
    maxPolls: 300,
    // A commit no snapshot has: the seed carries everything.
    snapshots: () => ({ current: async () => ({ imageVersion: env.SF_RUNNER_CONTRACT_IMAGE_VERSION!, mainSha: "0".repeat(40) }) }),
  }), { timeoutMs: 20 * 60_000, dockerInChecks: true }); // maxPolls x pollMs is 15 minutes

  describe("Lambda MicroVM Runner on AWS: the MicroVM itself", { timeout: 10 * 60_000 }, () => {
    /** Boots a MicroVM from the snapshot with `task`'s execution role (Verify's has no Bedrock) and runs `script` as the agent's user. */
    async function inVm(script: string, task: Task = "verify") {
      const runId = `contract-mvm-${randomUUID()}`;
      const head = "0".repeat(40);
      await artifacts.put(runKey(runId, SEED_ARTIFACT), new Uint8Array());
      await artifacts.put(
        runKey(runId, START_ARTIFACT),
        JSON.stringify({ runId, repo: "contract/none", ticket: 1, task, branch: "main", triggers: [], headSha: head, checkRecipe: script, baseSha: head, mainSha: head, snapshot: { imageVersion: env.SF_RUNNER_CONTRACT_IMAGE_VERSION!, mainSha: head } }),
      );
      try {
        await backend.start(runId);
        // Boot only; then run the script directly, skipping prepare (the snapshot's checkout will do).
        for (let i = 0; i < 100 && JSON.parse(Buffer.from((await artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT)))!).toString()).phase === "boot"; i++) {
          await backend.check(runId).catch(() => undefined);
          await new Promise((r) => setTimeout(r, 2000));
        }
        const state = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT)))!).toString()) as { microvmId: string; endpoint: string; jobToken: string };
        const agentd = new AgentdClient();
        const conn = { endpoint: state.endpoint, proxyToken: await control.authToken(state.microvmId, AGENTD_PORT, 10), jobToken: state.jobToken };
        const job = await agentd.startJob(conn, { cmd: script, as: "agent", timeoutSec: 300 });
        for (;;) {
          const status = await agentd.job(conn, job);
          if (status.state === "done") return status;
          await new Promise((r) => setTimeout(r, 2000));
        }
      } finally {
        await backend.terminate(runId);
      }
    }

    it("has Postgres and Docker available to every Run, Verify's included (#15)", async () => {
      const r = await inVm("pg_isready -h 127.0.0.1 && docker info --format '{{.ServerVersion}}'");
      expect(r.exitCode).toBe(0);
    });

    it("reaches the allow-listed npm registry, but no other domain, GitHub included", async () => {
      const probe = (url: string) => `curl -s -m 8 -o /dev/null -w '%{http_code}' ${url} || echo blocked`;
      const r = await inVm(`echo "npm=$(${probe("https://registry.npmjs.org/")}) gh=$(${probe("https://github.com/")}) ex=$(${probe("https://example.com/")})"`);
      expect(r.stdout).toMatch(/npm=200/);
      expect(r.stdout).toMatch(/gh=(000)?blocked/);
      expect(r.stdout).toMatch(/ex=(000)?blocked/);
    });

    // Network Firewall, not DNS, must stop these (ADR-0006). Each probe prints `<HTTP code>:<curl exit>`; with -k a
    // connection the firewall let through would show a real HTTP code. 1.1.1.1 and 1.0.0.1 tell the two apart in
    // the alert log.
    const BARE_IP = "1.1.1.1";
    const FORGED_SNI_IP = "1.0.0.1";
    let egressProbedAt: number | undefined;

    it("blocks a direct-IP connection, an allowed name sent to another IP, and DNS through an outside resolver", async () => {
      const curl = (args: string) => `$(curl -sk -m 8 -o /dev/null -w '%{http_code}' ${args}; echo ":$?")`;
      egressProbedAt = Date.now() - 60_000;
      const r = await inVm(
        [
          `echo "bare=${curl(`https://${BARE_IP}/`)}"`,
          `echo "plain=${curl(`http://${BARE_IP}/`)}"`,
          `echo "forged=${curl(`--resolve registry.npmjs.org:443:${FORGED_SNI_IP} https://registry.npmjs.org/`)}"`,
          `echo "npm=${curl("https://registry.npmjs.org/")}"`,
          `cat > /tmp/dns-probe.cjs <<'EOF'`,
          `const r = new (require("node:dns").promises.Resolver)({ timeout: 3000, tries: 1 });`,
          `r.setServers(["8.8.8.8"]);`,
          `r.resolve4("example.com").then((a) => console.log("dns=answered:" + a), (e) => console.log("dns=blocked:" + e.code));`,
          `EOF`,
          `node /tmp/dns-probe.cjs`,
        ].join("\n"),
      );
      expect(r.stdout).toMatch(/bare=000:[1-9]/);
      expect(r.stdout).toMatch(/plain=000:[1-9]/);
      expect(r.stdout).toMatch(/forged=000:[1-9]/);
      expect(r.stdout).toMatch(/npm=200:0/); // the allow-list still passes the real thing
      expect(r.stdout).toMatch(/dns=blocked/);
    });

    it.runIf(env.SF_RUNNER_CONTRACT_FIREWALL_LOGS)("records the direct-IP and forged-SNI connections as blocked in the firewall's alert log", async () => {
      expect(egressProbedAt, "the egress probes must run first").toBeDefined();
      const cwl = new CloudWatchLogsClient({ region });
      const blockedTo = async (ip: string) => {
        const out = await cwl.send(new FilterLogEventsCommand({
          logGroupName: env.SF_RUNNER_CONTRACT_FIREWALL_LOGS!,
          startTime: egressProbedAt,
          filterPattern: `{ $.event.alert.action = "blocked" && $.event.dest_ip = "${ip}" }`,
          limit: 1,
        }));
        return (out.events ?? []).length > 0;
      };
      // Network Firewall delivers alert logs in batches, a few minutes behind.
      const seen = { bare: false, forged: false };
      for (let i = 0; i < 40 && !(seen.bare && seen.forged); i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 15_000));
        seen.bare ||= await blockedTo(BARE_IP);
        seen.forged ||= await blockedTo(FORGED_SNI_IP);
      }
      expect(seen).toEqual({ bare: true, forged: true });
    }, 15 * 60_000);

    // The Runner image has no AWS SDK, so the probe signs its own InvokeModel (its signer is checked against the SDK's
    // in bedrock-probe.test.ts). It prints {"status", "error", "address"} for each profile it's given.
    const probe = Buffer.from(readFileSync(new URL("../support/bedrock-probe.mjs", import.meta.url))).toString("base64");
    const invoke = (arns: Record<string, string | undefined>) =>
      [
        `echo '${probe}' | base64 -d > /tmp/bedrock-probe.mjs`,
        ...Object.entries(arns).filter(([, arn]) => arn).map(([name, arn]) => `echo "${name}=$(MODEL_ARN='${arn}' AWS_REGION='${region}' node /tmp/bedrock-probe.mjs)"`),
      ].join("\n");
    const result = (stdout: string, name: string) => JSON.parse(new RegExp(`^${name}=(.*)$`, "m").exec(stdout)![1]!) as { status: number; error?: string; address: string };
    const PRIVATE = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/;

    it.runIf(profileFor("implement"))("lets an agent role invoke its own inference profile, through the interface endpoint, and no other Task's", async () => {
      const r = await inVm(invoke({ own: profileFor("implement"), other: profileFor("review") ?? profileFor("explore") }), "implement");
      const own = result(r.stdout, "own");
      expect(own.address, "bedrock-runtime resolves to the interface endpoint").toMatch(PRIVATE);
      expect(own).toMatchObject({ status: 200 });
      if (/^other=/m.test(r.stdout)) expect(result(r.stdout, "other")).toMatchObject({ status: 403, error: "AccessDeniedException" });
    });

    it.runIf(profileFor("implement"))("doesn't let Verify's role invoke Bedrock at all", async () => {
      const r = await inVm(invoke({ implement: profileFor("implement") }), "verify");
      expect(result(r.stdout, "implement")).toMatchObject({ status: 403, error: "AccessDeniedException" });
    });
  });
}
