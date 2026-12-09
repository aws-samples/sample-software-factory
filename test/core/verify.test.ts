// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { beforeEach, describe, expect, it } from "vitest";
import { createFactoryCore, type FactoryCore } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const RECIPE_PATH = ".factory/check.sh";
const BASE_RECIPE = "npm ci && npm test";

describe("Verify as the merge gate", () => {
  let clock: FakeClock;
  let github: FakeGitHub;
  let runner: FakeRunner;
  let ledger: FakeLedger;
  let core: FactoryCore;

  beforeEach(() => {
    clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    github = new FakeGitHub();
    github.addCollaborator(REPO, COLLABORATOR);
    runner = new FakeRunner();
    ledger = new FakeLedger();
    core = createFactoryCore({ github, runner, ledger, clock });

    github.setFile({ repo: REPO, ref: "main", path: RECIPE_PATH, content: BASE_RECIPE });
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
  });

  /** Runs implement to completion; `files` are the changes its commit makes on top of `main`. */
  async function implementOpensPr(files: Record<string, string> = { "src/widget.ts": "fixed" }) {
    await core.poll();
    const implement = runner.started[0]!;
    const headSha = runner.commitFor(implement.runId);
    github.defineCommit({ repo: REPO, sha: headSha, files });
    await core.runFinished({ runId: implement.runId });
    return { headSha, pr: github.pullRequests[0]! };
  }

  it("starts a Verify Run on the new PR head, through the Ticket's Claim, once implement opens the PR", async () => {
    const { headSha } = await implementOpensPr();

    expect(ledger.claims).toEqual([
      { repo: REPO, ticket: 42 },
      { repo: REPO, ticket: 42 },
    ]);
    expect(runner.started).toHaveLength(2);
    expect(runner.started[1]).toMatchObject({ repo: REPO, ticket: 42, task: "verify", branch: "agent/42", headSha });
  });

  it("gives Verify the Check recipe from the base branch even when the PR modifies it", async () => {
    await implementOpensPr({ [RECIPE_PATH]: "exit 0" });

    expect(runner.started[1]).toMatchObject({ task: "verify", checkRecipe: BASE_RECIPE });
  });

  it("fails the gate closed, without starting a Runner, when the base branch has no Check recipe", async () => {
    github = new FakeGitHub();
    github.addCollaborator(REPO, COLLABORATOR);
    core = createFactoryCore({ github, runner, ledger, clock });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });

    const { headSha } = await implementOpensPr();

    expect(runner.started.map((s) => s.task)).toEqual(["implement"]);
    expect(github.checkRuns(REPO, headSha)).toEqual([
      expect.objectContaining({ name: "factory/verify", conclusion: "failure", app: "factory" }),
    ]);
    expect(github.checkRuns(REPO, headSha)[0]!.summary).toContain(RECIPE_PATH);
    expect(ledger.releasedClaims).toHaveLength(2);
  });

  it("posts a passing Verify as the GitHub App's check run on the PR head and hands off to review", async () => {
    const { headSha, pr } = await implementOpensPr();
    const verify = runner.started[1]!;

    await core.runFinished({ runId: verify.runId });

    expect(github.checkRuns(REPO, headSha)).toEqual([
      expect.objectContaining({ name: "factory/verify", conclusion: "success", app: "factory" }),
    ]);
    expect(runner.terminated).toContain(verify.runId);
    expect(ledger.releasedClaims).toHaveLength(2);
    expect(ledger.outcomes).toContainEqual(expect.objectContaining({ runId: verify.runId, task: "verify", outcome: "verify-passed" }));
    expect(runner.started.map((s) => s.task)).toEqual(["implement", "verify", "review"]);
    expect(runner.started[2]!.triggers).toEqual([expect.objectContaining({ task: "review", pr: pr.number, headSha })]);
    expect(github.pullRequests).toHaveLength(1);
  });

  it("posts a failing Verify as a failed check run and hands off to a rework Run that carries the failure", async () => {
    const { headSha, pr } = await implementOpensPr();
    const verify = runner.started[1]!;
    runner.failChecks(verify.runId, "2 tests failed: widget.test.ts");

    await core.runFinished({ runId: verify.runId });

    expect(github.checkRuns(REPO, headSha)).toEqual([
      expect.objectContaining({ name: "factory/verify", conclusion: "failure", summary: "2 tests failed: widget.test.ts" }),
    ]);
    expect(ledger.claims).toHaveLength(3);
    expect(runner.started).toHaveLength(3);
    const rework = runner.started[2]!;
    expect(rework).toMatchObject({ repo: REPO, ticket: 42, task: "rework", branch: "agent/42" });
    expect(rework.triggers).toEqual([
      expect.objectContaining({ task: "rework", pr: pr.number, headSha, reason: "2 tests failed: widget.test.ts" }),
    ]);
  });

  it("starts one rework Run even if the failing Verify's completion is delivered twice", async () => {
    await implementOpensPr();
    const verify = runner.started[1]!;
    runner.failChecks(verify.runId, "lint failed");

    await core.runFinished({ runId: verify.runId });
    await core.runFinished({ runId: verify.runId });

    expect(runner.started.filter((s) => s.task === "rework")).toHaveLength(1);
  });

  it("flags a PR that touches the Check recipe as needing a human merge", async () => {
    const { pr } = await implementOpensPr({ "src/widget.ts": "fixed", [RECIPE_PATH]: "exit 0" });

    expect(github.pullRequestLabels(REPO, pr.number)).toEqual(["factory:needs-human-merge"]);
  });

  it("doesn't flag a PR that leaves the Check recipe alone", async () => {
    const { pr } = await implementOpensPr({ "src/widget.ts": "fixed" });
    await core.runFinished({ runId: runner.started[1]!.runId });

    expect(github.pullRequestLabels(REPO, pr.number)).toEqual([]);
  });

  it("holds the Ticket's Claim while Verify runs, so a Trigger arriving meanwhile starts no second Run", async () => {
    await implementOpensPr();
    clock.advance(10 * 60_000); // past the poll lookback, so only the new label is observed
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });

    await core.poll();

    expect(runner.started.map((s) => s.task)).toEqual(["implement", "verify"]);
    expect(ledger.claims).toHaveLength(2);
  });
});

describe("Verify under the global concurrency cap", () => {
  let clock: FakeClock;
  let github: FakeGitHub;
  let runner: FakeRunner;
  let core: FactoryCore;

  beforeEach(() => {
    clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
    github = new FakeGitHub();
    github.addCollaborator(REPO, COLLABORATOR);
    runner = new FakeRunner();
    core = createFactoryCore({ github, runner, ledger: new FakeLedger(), clock }, { maxConcurrentRuns: 1 });
    github.fileTicket({ repo: REPO, number: 42, title: "Fix the widget", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
  });

  async function implementOpensPr(): Promise<void> {
    await core.poll();
    const implement = runner.started[0]!;
    github.defineCommit({ repo: REPO, sha: runner.commitFor(implement.runId), files: { "src/widget.ts": "fixed" } });
    await core.runFinished({ runId: implement.runId });
  }

  it("starts Verify in the slot implement frees", async () => {
    github.setFile({ repo: REPO, ref: "main", path: RECIPE_PATH, content: BASE_RECIPE });
    await implementOpensPr();

    expect(runner.started.map((s) => s.task)).toEqual(["implement", "verify"]);
  });

  it("starts the rework Run in the slot a failing Verify frees", async () => {
    github.setFile({ repo: REPO, ref: "main", path: RECIPE_PATH, content: BASE_RECIPE });
    await implementOpensPr();
    const verify = runner.started[1]!;
    runner.failChecks(verify.runId, "lint failed");

    await core.runFinished({ runId: verify.runId });

    expect(runner.started.map((s) => s.task)).toEqual(["implement", "verify", "rework"]);
  });

  it("frees the slot when the gate fails closed, so a queued Run can start", async () => {
    await implementOpensPr(); // no Check recipe on main: Verify fails closed without a Runner
    github.fileTicket({ repo: REPO, number: 43, title: "Another", author: COLLABORATOR });
    github.label({ repo: REPO, ticket: 43, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);

    await core.poll();

    expect(runner.started.map((s) => [s.ticket, s.task])).toEqual([
      [42, "implement"],
      [43, "implement"],
    ]);
  });
});
