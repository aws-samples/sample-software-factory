// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The stub agent: stands in for Claude Code inside the MicroVM until agent Runs are allowed (#13 makes Network
// Firewall or an egress proxy a prerequisite). It makes the stub Runner's fixed commit on the checked-out branch:
// for a rework whose base moved, first a merge of refs/remotes/origin/main (branch tip first, so the branch only moves
// forward); a conflict fails the Run. Any other Task fails the Run, so it never forges a review or an explore report,
// unless FACTORY_STUB_REPORTS=1 (the `load-stub` agent mode, for load tests only, #19): then a review passes and an
// explore hands off to implement. Reads the Run's start request (no credentials in it) on stdin.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const start = JSON.parse(readFileSync(0, "utf8"));
if (process.env.FACTORY_STUB_REPORTS === "1" && (start.task === "review" || start.task === "explore")) {
  const out = join(process.env.FACTORY_WORKSPACE ?? "/workspace", "out");
  mkdirSync(out, { recursive: true });
  const report =
    start.task === "review"
      ? { verdict: "pass", findings: ["Load-test stub review: no agent ran, so nothing was judged."] }
      : { findings: "Load-test stub explore: no agent ran.", next: "implement" };
  writeFileSync(join(out, "report.json"), JSON.stringify(report));
  console.log(`stub ${start.task} report`);
  process.exit(0);
}
if (start.task !== "implement" && start.task !== "rework") {
  console.error(`the stub agent does not do ${start.task} Runs`);
  process.exit(2);
}
const repo = join(process.env.FACTORY_WORKSPACE ?? "/workspace", "repo");
const ident = { GIT_AUTHOR_NAME: "software-factory stub Runner", GIT_AUTHOR_EMAIL: "stub-runner@software-factory.invalid" };
const env = { ...process.env, ...ident, GIT_COMMITTER_NAME: ident.GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL: ident.GIT_AUTHOR_EMAIL };
const git = (args, { extraEnv = {}, input = "" } = {}) => execFileSync("git", args, { cwd: repo, env: { ...env, ...extraEnv }, encoding: "utf8", input }).trim();

const head = git(["rev-parse", "HEAD"]);
let tree = head;
const parents = [head];
if (start.task === "rework" && (start.triggers ?? []).some((t) => t.baseMoved)) {
  const main = git(["rev-parse", "refs/remotes/origin/main"]);
  const merged = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", head, main], { cwd: repo, env, encoding: "utf8" });
  if (merged.status === 1) {
    console.error(`merging main (${main}) into ${start.branch} conflicts in ${merged.stdout.split("\n").slice(1).filter(Boolean).join(", ")}`);
    process.exit(1);
  }
  if (merged.status !== 0) throw new Error(`git merge-tree failed: ${merged.stderr}`);
  tree = merged.stdout.split("\n")[0].trim();
  parents.push(main);
}

// Outside `.factory/`, which holds the Check recipe: a change there always needs a human merge (#18).
const path = `factory-stub/ticket-${start.ticket}.md`;
const previous = spawnSync("git", ["show", `${tree}:${path}`], { cwd: repo, env, encoding: "utf8" });
const line = `- ${start.task} Run ${start.runId}\n`;
const content = previous.status === 0 ? previous.stdout + line : `# Stub Runner commits for Ticket #${start.ticket}\n\n${line}`;
const index = { GIT_INDEX_FILE: join(repo, ".git", "factory-stub-index") };
git(["read-tree", tree], { extraEnv: index });
const blob = git(["hash-object", "-w", "--stdin"], { input: content });
git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { extraEnv: index });
const newTree = git(["write-tree"], { extraEnv: index });
rmSync(index.GIT_INDEX_FILE, { force: true });
const message =
  parents.length > 1
    ? `Stub rework Run for #${start.ticket}: merge main (${parents[1]})\n\nRun ${start.runId}. No agent ran; this is the stub Runner's fixed commit.\n`
    : `Stub ${start.task} Run for #${start.ticket}\n\nRun ${start.runId}. No agent ran; this is the stub Runner's fixed commit.\n`;
const commit = git(["commit-tree", newTree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: message });
git(["update-ref", "HEAD", commit, head]);
git(["reset", "-q", "--hard", commit]);
console.log(`stub commit ${commit}`);
