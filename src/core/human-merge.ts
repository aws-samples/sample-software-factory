// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// What makes a PR need a human merge, whatever its repo's Autonomous setting (ADR-0003, #18).
//
// Verify reads the Check recipe from the base branch, but what the recipe runs comes from the PR: its package.json
// scripts, its test and typecheck config, and its tests. So a PR that changes any of those, or that deletes or skips
// tests, could make Verify pass by weakening the checks rather than by passing them. The factory never merges one
// itself. The rule is decided here, in the core, from the PR's diff against the base, never from inside a Runner.
import { matchesAny } from "./globs.js";
import type { ChangedFile, ChangedFiles } from "./ports.js";

/** Where a Target repo keeps its Check recipe. Always read from the base branch, never from the PR under test. */
export const CHECK_RECIPE_PATH = ".factory/check.sh";

/** A repo's compiled human-merge rule, from the registry. */
export interface HumanMergeRule {
  /** Paths that decide what Verify runs. Any change to one needs a human merge. */
  readonly protectedPaths: readonly RegExp[];
  /** Test files. Deleting one, or adding a line that skips or narrows tests in one, needs a human merge. */
  readonly testFiles: readonly RegExp[];
}

/**
 * Added lines that skip tests, or narrow a run to some of them: Vitest, Jest, Mocha and Jasmine modifiers
 * (`it.skip`, `describe.only`, `test.todo`, `it.skipIf`, `xit`, `fdescribe`, `this.skip()`), pytest and unittest skips,
 * and Go's `t.Skip`.
 */
const SKIP_MARKER =
  /\b(?:describe|context|suite|it|test|bench)\s*\.\s*(?:skip|only|todo|skipIf|runIf|fails)\b|\b[xf](?:describe|context|it|test)\s*\(|\bthis\.skip\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|\bpytest\.skip\s*\(|\bt\.Skip(?:Now|f)?\s*\(/;

/**
 * Why the factory must not merge a PR with this diff itself, one reason per file, or nothing if it may. A diff the
 * host listed only in part needs a human merge: what it left out can't be checked.
 */
export function humanMergeReasons(diff: ChangedFiles, rule: HumanMergeRule): string[] {
  const reasons: string[] = [];
  if (!diff.complete) reasons.push("The diff is too large for the factory to check in full.");
  for (const file of diff.files) {
    const reason = reasonFor(file, rule);
    if (reason) reasons.push(reason);
  }
  return reasons;
}

function reasonFor(file: ChangedFile, rule: HumanMergeRule): string | undefined {
  const paths = file.previousPath === undefined ? [file.path] : [file.previousPath, file.path];
  const touched = paths.find((p) => matchesAny(p, rule.protectedPaths));
  if (touched !== undefined) {
    return touched === CHECK_RECIPE_PATH ? `It changes the Check recipe (\`${touched}\`).` : `It changes \`${touched}\`, which decides what Verify runs.`;
  }

  const wasTest = paths.some((p) => matchesAny(p, rule.testFiles));
  if (!wasTest) return undefined;
  if (file.status === "removed") return `It deletes the test file \`${file.path}\`.`;
  if (file.status === "renamed" && !matchesAny(file.path, rule.testFiles)) {
    return `It moves the test file \`${file.previousPath}\` to \`${file.path}\`, where it no longer counts as a test.`;
  }
  if (file.addedLines === undefined) return `It changes the test file \`${file.path}\` in a way the factory can't read (no patch).`;
  if (file.addedLines.some((line) => SKIP_MARKER.test(line))) return `It skips or narrows tests in \`${file.path}\`.`;
  return undefined;
}
