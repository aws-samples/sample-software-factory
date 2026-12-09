// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Target repo registry: the factory's own, typed config of the repos it works on. It is versioned in this repo
// and deployed with the factory, never read from a target repo, so nothing an agent commits can change it (in
// particular, no PR can make its own repo Autonomous).
import { compileGlob } from "./globs.js";
import type { HumanMergeRule } from "./human-merge.js";
import type { Task } from "./ports.js";

/** The models a Task may run on. Verify has no agent, so it has no model. */
export type ModelId = "claude-opus-5-5" | "claude-sonnet-5-5";

/** Tasks that run an agent, and so need a model. */
export type AgentTask = Exclude<Task, "verify">;

export interface TargetRepoConfig {
  readonly repo: string; // "owner/name"
  /** Whether the factory may merge this repo's PRs itself, once review and Verify pass (ADR-0004). */
  readonly autonomous: boolean;
  /** The model each agent Task runs on. */
  readonly models: Readonly<Record<AgentTask, ModelId>>;
  /** This repo's share of the global concurrency cap, in (0, 1]: it may hold at most ceil(share x cap) slots. */
  readonly concurrencyShare: number;
  /** What makes one of this repo's PRs need a human merge, even when the repo is Autonomous (#18). */
  readonly humanMerge: HumanMergeRule;
  /**
   * Checks another system must have passed on a commit before the factory fast-forwards `main` to it (ADR-0019). Empty
   * for a repo that names none: it merges on Verify and review alone.
   */
  readonly requiredChecks: readonly RequiredCheck[];
  /** How long a PR that passed Verify and review waits for its required checks before it goes to a human. */
  readonly requiredCheckTimeoutMs: number;
}

/**
 * A check run another system posts on a PR's commits, such as a GitHub Actions job (ADR-0019). The factory counts one
 * only from `app`, so its own GitHub App can't satisfy it, and nor can anything inside a Runner.
 */
export interface RequiredCheck {
  /** The check run's name. For a GitHub Actions job, the job's `name`. */
  readonly name: string;
  /** The slug of the GitHub App that must have posted it: `github-actions` for GitHub Actions. */
  readonly app: string;
}

/**
 * The paths whose changes need a human merge, and the files that count as tests. Each list, when given, replaces the
 * default rather than adding to it, except that `.factory/**` (the Check recipe and its helpers) is always protected.
 */
export interface HumanMergeEntry {
  readonly protectedPaths?: readonly string[];
  readonly testFiles?: readonly string[];
}

/** What a registry entry must say. Anything left out takes the conservative default. */
export interface TargetRepoEntry {
  readonly repo: string;
  readonly autonomous: boolean;
  readonly models?: Partial<Readonly<Record<AgentTask, ModelId>>>;
  readonly concurrencyShare?: number;
  readonly humanMerge?: HumanMergeEntry;
  /** Checks another system must pass on a commit before the factory merges it (ADR-0019). Default: none. */
  readonly requiredChecks?: readonly RequiredCheck[];
  /** Minutes a PR waits for its required checks before Escalation. Default DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES. */
  readonly requiredCheckTimeoutMinutes?: number;
}

/**
 * A GitHub Actions job typically reports within minutes of a push, and a PR's checks start when its commit is pushed,
 * long before review passes. Half an hour without one means CI is down or misconfigured: a human looks.
 */
export const DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES = 30;

/** Opus for the Tasks that write code, Sonnet for the ones that read and judge (#1, story 48). */
export const DEFAULT_MODELS: Readonly<Record<AgentTask, ModelId>> = {
  explore: "claude-sonnet-5-5",
  implement: "claude-opus-5-5",
  review: "claude-sonnet-5-5",
  rework: "claude-opus-5-5",
};

/** Always protected, whatever an entry says: the Check recipe lives here (ADR-0003). */
const ALWAYS_PROTECTED = ".factory/**";

/** The files that decide what a typical Node repo's checks run: its scripts, and its test and typecheck config. */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ALWAYS_PROTECTED,
  "**/package.json",
  "**/tsconfig*.json",
  "**/{vitest,vite,jest,playwright,cypress}.config.*",
  "**/vitest.workspace.*",
  "**/.mocharc*",
  "**/eslint.config.*",
  "**/.eslintrc*",
];

/** Common test file layouts. */
export const DEFAULT_TEST_FILES: readonly string[] = [
  "**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  "**/__tests__/**",
  "**/{test,tests}/**",
  "**/test_*.py",
  "**/*_test.{py,go}",
];

/**
 * Protected too on a repo with required checks, whatever its entry says: they decide what a GitHub Actions check runs,
 * and a PR that changes them could make its own check pass (ADR-0019).
 */
export const CHECK_WORKFLOW_PATHS: readonly string[] = [".github/workflows/**", ".github/actions/**"];

/** The factory's own check run. A required check can't name it: the factory's App posts it (ADR-0003, ADR-0019). */
const VERIFY_CHECK_NAME = "factory/verify";

const DEFAULT_CONCURRENCY_SHARE = 1;
const MODEL_IDS: readonly ModelId[] = ["claude-opus-5-5", "claude-sonnet-5-5"];

export interface TargetRepoRegistry {
  /** The registered repos, in registry order. */
  readonly repos: readonly string[];
  /** A repo's config. A repo the registry doesn't list is never Autonomous and runs on the default models. */
  lookup(repo: string): TargetRepoConfig;
}

/** `owner/name` on GitHub, as the stack's `TargetRepo` parameter and the registry both require. */
export const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * The Target repos one deployment works on (#40), from the stack's `TargetRepo` parameter: one `owner/name`, or
 * several joined by commas. A malformed or repeated repo fails the invocation, so a bad deploy shows at its first poll.
 */
export function parseTargetRepoList(value: string): readonly string[] {
  const repos = value.split(",").map((r) => r.trim());
  const seen = new Set<string>();
  for (const repo of repos) {
    if (!REPO_PATTERN.test(repo)) throw new Error(`Target repo ${JSON.stringify(repo)} is not owner/name`);
    if (seen.has(repo)) throw new Error(`Target repo ${repo} is listed twice`);
    seen.add(repo);
  }
  return Object.freeze(repos);
}

/** Validates the registry once, at load: a malformed entry fails the factory's start, not a Run. */
export function defineTargetRepos(entries: readonly TargetRepoEntry[]): TargetRepoRegistry {
  const byRepo = new Map<string, TargetRepoConfig>();
  for (const entry of entries) {
    if (!REPO_PATTERN.test(entry.repo)) throw new Error(`Target repo ${JSON.stringify(entry.repo)} is not owner/name`);
    if (byRepo.has(entry.repo)) throw new Error(`Target repo ${entry.repo} is registered twice`);
    if (typeof entry.autonomous !== "boolean") throw new Error(`Target repo ${entry.repo} must say whether it is Autonomous`);
    const models = { ...DEFAULT_MODELS, ...entry.models };
    for (const [task, model] of Object.entries(models)) {
      if (!(task in DEFAULT_MODELS)) throw new Error(`Target repo ${entry.repo} sets a model for ${task}, which runs no agent`);
      if (!MODEL_IDS.includes(model)) throw new Error(`Target repo ${entry.repo} sets unknown model ${JSON.stringify(model)} for ${task}`);
    }
    const concurrencyShare = entry.concurrencyShare ?? DEFAULT_CONCURRENCY_SHARE;
    if (!(concurrencyShare > 0 && concurrencyShare <= 1)) throw new Error(`Target repo ${entry.repo}'s concurrency share must be in (0, 1]`);
    const requiredChecks = requiredChecksOf(entry);
    const timeoutMinutes = entry.requiredCheckTimeoutMinutes ?? DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES;
    if (!(timeoutMinutes > 0 && timeoutMinutes <= 24 * 60)) throw new Error(`Target repo ${entry.repo}'s requiredCheckTimeoutMinutes must be in (0, 1440]`);
    const humanMerge = humanMergeRule(entry.repo, entry.humanMerge, requiredChecks.length > 0 ? CHECK_WORKFLOW_PATHS : []);
    byRepo.set(
      entry.repo,
      Object.freeze({
        repo: entry.repo,
        autonomous: entry.autonomous,
        models: Object.freeze(models),
        concurrencyShare,
        humanMerge,
        requiredChecks,
        requiredCheckTimeoutMs: timeoutMinutes * 60_000,
      }),
    );
  }
  const repos = Object.freeze([...byRepo.keys()]);
  return {
    repos,
    lookup(repo) {
      return (
        byRepo.get(repo) ?? {
          repo,
          autonomous: false,
          models: DEFAULT_MODELS,
          concurrencyShare: DEFAULT_CONCURRENCY_SHARE,
          humanMerge: DEFAULT_HUMAN_MERGE,
          requiredChecks: [],
          requiredCheckTimeoutMs: DEFAULT_REQUIRED_CHECK_TIMEOUT_MINUTES * 60_000,
        }
      );
    },
  };
}

const DEFAULT_HUMAN_MERGE = humanMergeRule("(default)", undefined);

/** Validates an entry's required checks: each names a check and the App that must post it, once (ADR-0019). */
function requiredChecksOf(entry: TargetRepoEntry): readonly RequiredCheck[] {
  const checks = entry.requiredChecks ?? [];
  const seen = new Set<string>();
  for (const check of checks) {
    if (typeof check.name !== "string" || check.name.trim() === "") throw new Error(`Target repo ${entry.repo} has a required check with no name`);
    if (check.name === VERIFY_CHECK_NAME) throw new Error(`Target repo ${entry.repo} can't require ${VERIFY_CHECK_NAME} as an independent check: the factory posts it`);
    if (typeof check.app !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(check.app)) {
      throw new Error(`Target repo ${entry.repo}'s required check ${JSON.stringify(check.name)} must name the GitHub App slug that posts it`);
    }
    const key = JSON.stringify([check.name, check.app]);
    if (seen.has(key)) throw new Error(`Target repo ${entry.repo} requires check ${JSON.stringify(check.name)} from ${check.app} twice`);
    seen.add(key);
  }
  return Object.freeze(checks.map((c) => Object.freeze({ name: c.name, app: c.app })));
}

/**
 * Compiles an entry's human-merge lists, defaulting each, and always protecting `.factory/**` and `alsoProtected`
 * (the CI workflows, on a repo with required checks).
 */
function humanMergeRule(repo: string, entry: HumanMergeEntry | undefined, alsoProtected: readonly string[] = []): HumanMergeRule {
  const compile = (list: string, globs: readonly string[]) =>
    Object.freeze(
      globs.map((g) => {
        try {
          return compileGlob(g);
        } catch (e) {
          throw new Error(`Target repo ${repo}'s humanMerge.${list}: ${(e as Error).message}`);
        }
      }),
    );
  const protectedPaths = new Set([ALWAYS_PROTECTED, ...alsoProtected, ...(entry?.protectedPaths ?? DEFAULT_PROTECTED_PATHS)]);
  return Object.freeze({
    protectedPaths: compile("protectedPaths", [...protectedPaths]),
    testFiles: compile("testFiles", entry?.testFiles ?? DEFAULT_TEST_FILES),
  });
}
