// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectoryArtifactStore } from "../../src/adapters/artifacts.js";
import { StubRunnerBackend } from "../../src/adapters/runner-backend.js";
import { describeRunnerContract } from "./runner.contract.js";

describeRunnerContract("stub Runner", async () => {
  const artifacts = new DirectoryArtifactStore(join(await mkdtemp(join(tmpdir(), "stub-contract-")), "artifacts"));
  return { artifacts, backend: new StubRunnerBackend({ artifacts }), runsChecks: false };
});
