// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner contract against the Lambda MicroVM Runner adapter, with the MicroVMs API and S3 presigning stood in for
// locally: the adapter, agentd and the image's scripts are the real ones. See microvm-runner.test.ts for real MicroVMs.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectoryArtifactStore } from "../../src/adapters/artifacts.js";
import { git } from "../../src/adapters/git.js";
import { MicrovmRunner } from "../../src/adapters/microvm/microvm-runner.js";
import { LocalMicrovmControl, LocalPresignedUrls } from "../support/local-microvm.js";
import { describeRunnerContract } from "./runner.contract.js";

describeRunnerContract("Lambda MicroVM Runner (local agentd)", async () => {
  const artifacts = new DirectoryArtifactStore(join(await mkdtemp(join(tmpdir(), "mvm-contract-")), "artifacts"));
  const urls = await new LocalPresignedUrls(artifacts).listen();
  let snapshot: { remote: string; mainSha: string } | undefined;
  const control = new LocalMicrovmControl(() => snapshot!);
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
    pollMs: 50,
    // The snapshot is built from main as it is when the first Run starts; later Runs get deltas against it.
    snapshots: (remote) => ({
      async current() {
        snapshot ??= { remote, mainSha: (await git(["rev-parse", "refs/heads/main"], { cwd: remote })).stdout.trim() };
        return { imageVersion: "1", mainSha: snapshot.mainSha };
      },
    }),
    cleanup: async () => {
      await control.terminateAll();
      await urls.close();
    },
  };
});
