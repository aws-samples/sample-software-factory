// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Names of the per-repo Runner snapshots (MicroVM images). One image per Target repo; each build is a new version.
import { createHash } from "node:crypto";

/** Image names start with this; the build and runner roles are scoped to it. */
export const RUNNER_IMAGE_PREFIX = "sf-runner";

/** The MicroVM image name for a Target repo ("owner/name"): readable, unique, and within the API's limits. */
export function runnerImageName(repo: string): string {
  const readable = repo.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  const hash = createHash("sha256").update(repo).digest("hex").slice(0, 8);
  return `${RUNNER_IMAGE_PREFIX}-${readable}-${hash}`;
}

export function runnerImageArn(repo: string, env: { partition?: string; region: string; account: string }): string {
  return `arn:${env.partition ?? "aws"}:lambda:${env.region}:${env.account}:microvm-image:${runnerImageName(repo)}`;
}
