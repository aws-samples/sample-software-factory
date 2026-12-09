// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner contract against the real Runner image in Docker: the adapter, agentd, the image's scripts and the image
// itself are the real ones; only the MicroVMs API and S3 presigning are stood in for. Catches what local mode skips
// (runuser, users and groups, the jobs' PATH, start.sh's services, hook shapes) in minutes, before a deploy.
// Opt-in, needs Docker: SF_RUNNER_DOCKER=1 npx vitest run test/contracts/microvm-runner-docker.test.ts
// The first image build takes several minutes; later ones are cached.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DirectoryArtifactStore } from "../../src/adapters/artifacts.js";
import { AgentdClient } from "../../src/adapters/microvm/agentd-client.js";
import { MicrovmRunner } from "../../src/adapters/microvm/microvm-runner.js";
import { buildRunnerImage, DockerMicrovmControl } from "../support/docker-microvm.js";
import { LocalPresignedUrls } from "../support/local-microvm.js";
import { describeRunnerContract } from "./runner.contract.js";

if (process.env.SF_RUNNER_DOCKER !== "1") {
  describe.skip("Runner contract: Lambda MicroVM Runner (real image in Docker; set SF_RUNNER_DOCKER=1 to run)", () => {
    it("is opt-in", () => {});
  });
} else {
  vi.setConfig({ hookTimeout: 20 * 60_000 });
  let image: string;
  beforeAll(async () => {
    image = await buildRunnerImage();
  });

  describeRunnerContract(
    "Lambda MicroVM Runner (real image in Docker)",
    async () => {
      const artifacts = new DirectoryArtifactStore(join(await mkdtemp(join(tmpdir(), "mvm-docker-")), "artifacts"));
      // Containers reach the host's loopback through host.docker.internal; the URL server itself binds loopback only.
      const urls = await new LocalPresignedUrls(artifacts, { host: "host.docker.internal" }).listen();
      const control = new DockerMicrovmControl(image);
      const backend = new MicrovmRunner({
        artifacts,
        urls,
        control,
        config: {
          imageArn: () => "arn:aws:lambda:us-west-2:111111111111:microvm-image:sf-runner-test",
          executionRoleArn: (task) => `arn:aws:iam::111111111111:role/runner-${task}`,
          egressConnectorArn: "arn:aws:lambda:us-west-2:111111111111:network-connector:nc-egress",
          ingressConnectorArns: ["arn:aws:lambda:us-west-2:aws:network-connector:aws-network-connector:HTTP_INGRESS"],
          agent: "stub",
        },
      });
      return {
        artifacts,
        backend,
        runsChecks: true,
        pollMs: 250,
        // A commit no snapshot has: the seed carries everything into the image's stand-in checkout.
        snapshots: () => ({ current: async () => ({ imageVersion: "1", mainSha: "0".repeat(40) }) }),
        cleanup: async () => {
          await control.terminateAll();
          await urls.close();
        },
      };
    },
    { timeoutMs: 3 * 60_000, dockerInChecks: true },
  );

  describe("Runner image (real image in Docker)", { timeout: 3 * 60_000 }, () => {
    const agentd = new AgentdClient();

    async function booted() {
      const control = new DockerMicrovmControl(image);
      const jobToken = "t".repeat(43);
      const vm = await control.run({ imageIdentifier: "test", runHookPayload: JSON.stringify({ jobToken }) });
      const conn = { endpoint: vm.endpoint, proxyToken: "docker-proxy-token", jobToken };
      const run = async (cmd: string, as: "agent") => {
        const id = await agentd.startJob(conn, { cmd, as, timeoutSec: 120 });
        for (;;) {
          const job = await agentd.job(conn, id);
          if (job.state === "done") return job;
          await new Promise((r) => setTimeout(r, 300));
        }
      };
      return { control, vm, conn, run };
    }

    it("starts dockerd and Postgres before /ready, and passes /validate, which runs a job as the agent's user", async () => {
      const control = new DockerMicrovmControl(image);
      const { microvmId, ports } = await control.start();
      try {
        const hook = (name: string) => fetch(`${ports.hooks}/aws/lambda-microvms/runtime/v1/${name}`, { method: "POST" }).then((r) => r.status).catch(() => 0);
        let ready = 0;
        for (let i = 0; i < 240 && ready !== 200; i++) {
          ready = await hook("ready");
          if (ready !== 200) await new Promise((r) => setTimeout(r, 500));
        }
        expect(ready).toBe(200);
        expect(await control.logs(microvmId)).toMatch(/\[start\] dockerd up[\s\S]*\[start\] postgres up/);
        let validate = 0;
        for (let i = 0; i < 240 && (validate === 0 || validate === 503); i++) {
          validate = await hook("validate");
          if (validate === 503) await new Promise((r) => setTimeout(r, 500));
        }
        expect(validate).toBe(200);
      } finally {
        await control.terminateAll();
      }
    });

    it("takes the job token from Lambda's /run body, and runs no job before it", async () => {
      const { control, vm, conn } = await booted();
      try {
        expect(await agentd.health(conn)).toEqual({ ok: true, ready: true });
        const anonymous = await fetch(`${vm.endpoint}/jobs`, { method: "POST", body: JSON.stringify({ cmd: "true", as: "agent" }) });
        expect(anonymous.status).toBe(401);
      } finally {
        await control.terminateAll();
      }
    });

    it("runs jobs as the unprivileged factory user, with Docker and Postgres", async () => {
      const { control, run, conn } = await booted();
      try {
        const job = await run("id -un; id -u; docker info --format '{{.ServerVersion}}' && pg_isready -h 127.0.0.1", "agent");
        expect(job.exitCode, job.stderr).toBe(0);
        expect(job.stdout).toMatch(/^factory\n[1-9]\d*\n/);
        const check = await fetch(`${conn.endpoint}/jobs`, { method: "POST", headers: { "x-factory-job-token": conn.jobToken }, body: JSON.stringify({ cmd: "true", as: "check" }) });
        expect(check.status, "agentd has no Docker-less job user any more").toBe(400);
      } finally {
        await control.terminateAll();
      }
    });
  });
}
