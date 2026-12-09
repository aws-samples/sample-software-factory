// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { DEFAULT_MODELS, DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES, defineTargetRepos, parseTargetRepoList, type TargetRepoEntry } from "../../src/core/index.js";
import { humanMergeReasons } from "../../src/core/human-merge.js";
import { TARGET_REPOS } from "../../src/config/target-repos.js";

describe("the Target repo registry", () => {
  it("gives each registered repo its Autonomous flag, a model per Task and a concurrency share", () => {
    const registry = defineTargetRepos([
      { repo: "factory-org/auto", autonomous: true, models: { review: "claude-opus-5-5" }, concurrencyShare: 0.5 },
      { repo: "factory-org/manual", autonomous: false },
    ]);

    expect(registry.repos).toEqual(["factory-org/auto", "factory-org/manual"]);
    expect(registry.lookup("factory-org/auto")).toEqual({
      repo: "factory-org/auto",
      autonomous: true,
      models: { explore: "claude-sonnet-5-5", implement: "claude-opus-5-5", review: "claude-opus-5-5", rework: "claude-opus-5-5" },
      concurrencyShare: 0.5,
      humanMerge: { protectedPaths: expect.any(Array), testFiles: expect.any(Array) },
      requiredChecks: [],
      requiredCheckTimeoutMs: DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES * 60_000,
    });
    expect(registry.lookup("factory-org/manual")).toMatchObject({ autonomous: false, models: DEFAULT_MODELS, concurrencyShare: 1 });
  });

  it("treats a repo it doesn't list as not Autonomous", () => {
    expect(defineTargetRepos([]).lookup("someone/else")).toMatchObject({ autonomous: false, models: DEFAULT_MODELS });
  });

  it("is frozen once defined, so nothing can flip a repo to Autonomous at run time", () => {
    const config = defineTargetRepos([{ repo: "factory-org/manual", autonomous: false }]).lookup("factory-org/manual");
    expect(() => ((config as { autonomous: boolean }).autonomous = true)).toThrow();
  });

  it.each<[string, TargetRepoEntry[]]>([
    ["a repo that isn't owner/name", [{ repo: "not-a-repo", autonomous: false }]],
    ["a repo registered twice", [{ repo: "a/b", autonomous: false }, { repo: "a/b", autonomous: true }]],
    ["an Autonomous flag that isn't a boolean", [{ repo: "a/b", autonomous: "yes" as unknown as boolean }]],
    ["a model for Verify, which runs no agent", [{ repo: "a/b", autonomous: false, models: { verify: "claude-opus-5-5" } as never }]],
    ["an unknown model", [{ repo: "a/b", autonomous: false, models: { implement: "gpt-5" as never } }]],
    ["a concurrency share outside (0, 1]", [{ repo: "a/b", autonomous: false, concurrencyShare: 0 }]],
    ["an absolute protected path", [{ repo: "a/b", autonomous: false, humanMerge: { protectedPaths: ["/etc/passwd"] } }]],
    ["a test-file glob it can't read", [{ repo: "a/b", autonomous: false, humanMerge: { testFiles: ["test/{a"] } }]],
    ["a required check with no name", [{ repo: "a/b", autonomous: true, requiredChecks: [{ name: " ", app: "github-actions" }] }]],
    ["a required check with no App", [{ repo: "a/b", autonomous: true, requiredChecks: [{ name: "ci", app: "" }] }]],
    ["a required check whose App isn't a slug", [{ repo: "a/b", autonomous: true, requiredChecks: [{ name: "ci", app: "GitHub Actions" }] }]],
    ["the factory's own Verify as a required check", [{ repo: "a/b", autonomous: true, requiredChecks: [{ name: "factory/verify", app: "github-actions" }] }]],
    ["a required check named twice", [{ repo: "a/b", autonomous: true, requiredChecks: [{ name: "ci", app: "github-actions" }, { name: "ci", app: "github-actions" }] }]],
    ["a required-check timeout that isn't positive", [{ repo: "a/b", autonomous: true, requiredChecks: [{ name: "ci", app: "github-actions" }], requiredCheckTimeoutMinutes: 0 }]],
  ])("rejects %s", (_, entries) => {
    expect(() => defineTargetRepos(entries)).toThrow();
  });

  describe("the deployed list of Target repos (#40)", () => {
    it("takes one repo, as a single-repo stack always has, or several joined by commas", () => {
      expect(parseTargetRepoList("rddefauw/cohort-005-project")).toEqual(["rddefauw/cohort-005-project"]);
      expect(parseTargetRepoList("factory-org/a,factory-org/b.js, other-org/c")).toEqual(["factory-org/a", "factory-org/b.js", "other-org/c"]);
    });

    it.each([
      ["an empty value", ""],
      ["a trailing comma", "factory-org/a,"],
      ["a repo that isn't owner/name", "factory-org/a,just-a-name"],
      ["a repo listed twice", "factory-org/a,factory-org/b,factory-org/a"],
    ])("rejects %s", (_, value) => {
      expect(() => parseTargetRepoList(value)).toThrow();
    });

    it("gives each deployed repo its own registry entry, or the conservative default", () => {
      const registry = defineTargetRepos([{ repo: "factory-org/a", autonomous: true, concurrencyShare: 0.5 }]);
      const configs = parseTargetRepoList("factory-org/a,factory-org/b").map((r) => registry.lookup(r));
      expect(configs.map((c) => [c.repo, c.autonomous, c.concurrencyShare])).toEqual([
        ["factory-org/a", true, 0.5],
        ["factory-org/b", false, 1],
      ]);
    });
  });

  it("names the independent checks a repo's merges need, with the App that must post each, and their timeout (ADR-0019)", () => {
    const registry = defineTargetRepos([
      { repo: "factory-org/gated", autonomous: true, requiredChecks: [{ name: "independent-check", app: "github-actions" }], requiredCheckTimeoutMinutes: 45 },
    ]);
    expect(registry.lookup("factory-org/gated")).toMatchObject({ requiredChecks: [{ name: "independent-check", app: "github-actions" }], requiredCheckTimeoutMs: 45 * 60_000 });
    expect(registry.lookup("someone/else")).toMatchObject({ requiredChecks: [] });
  });

  it("protects the CI workflows on a repo with required checks, even when its entry replaces the protected paths (ADR-0019)", () => {
    const registry = defineTargetRepos([
      { repo: "factory-org/gated", autonomous: true, requiredChecks: [{ name: "ci", app: "github-actions" }], humanMerge: { protectedPaths: ["config/**"] } },
      { repo: "factory-org/plain", autonomous: true },
    ]);
    const diff = (path: string) => ({ files: [{ path, status: "modified" as const, addedLines: ["x"] }], complete: true });
    for (const path of [".github/workflows/independent-check.yml", ".github/actions/setup/action.yml"]) {
      expect(humanMergeReasons(diff(path), registry.lookup("factory-org/gated").humanMerge)).toEqual([`It changes \`${path}\`, which decides what Verify runs.`]);
      expect(humanMergeReasons(diff(path), registry.lookup("factory-org/plain").humanMerge)).toEqual([]); // as before for a repo without them
    }
  });

  it("loads the factory's own registry", () => {
    expect(TARGET_REPOS.repos.every((r) => /^[^/]+\/[^/]+$/.test(r))).toBe(true);
  });
});
