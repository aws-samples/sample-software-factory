// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The factory's Target repo registry. This file is the only place a repo becomes Autonomous: it is reviewed and
// versioned with the factory and baked into the core Lambda's image, never read from a target repo or the environment.
// A repo the factory works on (one of those in the stack's TargetRepo parameter, ADR-0018) but that isn't listed here is
// not Autonomous, runs on the default models (Opus for implement and rework, Sonnet for explore and review), and may
// take every slot. When the stack serves several repos, give each a concurrencyShare below 1.
//
// To let the factory merge a repo's PRs itself, add an entry such as:
//   { repo: "owner/name", autonomous: true, concurrencyShare: 0.5 },
// Even an Autonomous repo's PR needs a human merge when it changes what Verify runs, or deletes or skips tests (#18).
// The defaults suit a Node repo; set `humanMerge: { protectedPaths, testFiles }` to replace them (`.factory/**` stays).
//
// To make the factory's merges also wait for a check another system runs, such as a GitHub Actions job (ADR-0019):
//   requiredChecks: [{ name: "independent-check", app: "github-actions" }],
// Add it only once the repo's workflow reports that check on PRs (`scripts/independent-check/`); until then, every
// PR would wait out `requiredCheckTimeoutMinutes` (default 30) and go to a human.
import { defineTargetRepos } from "../core/target-repos.js";

export const TARGET_REPOS = defineTargetRepos([
  // No repo is Autonomous until you add it here, for example:
  //   { repo: "your-org/your-repo", autonomous: true },
  // AIF-107: the load-test repo (a fork of the reference repo). Autonomous so load tests reach the merge;
  // never put real code here. The pilot repo gets its own entry, not Autonomous (AIF-402).
  { repo: "devops-king-max/sf-load-test", autonomous: true },
]);
