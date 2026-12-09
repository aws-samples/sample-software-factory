// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The merge gate's independent check (ADR-0019). Verify's exit status comes from inside the VM that ran the PR's code,
// so on a repo that names one, the factory also needs a check run another system posted, such as a GitHub Actions job,
// on the exact commit it fast-forwards main to. A pending check holds the lane's turn without spending a Run, and the
// sweep looks again; a failed one, or one that never comes, goes to a human.
import { beforeEach, describe, expect, it } from "vitest";
import { STRANDED_AFTER_MS } from "../../src/core/factory-core.js";
import { createFactoryCore, defineTargetRepos, type FactoryCore, type TargetRepoEntry } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FACTORY_APP_SLUG, FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const MAIN_TIP = "main-1";
const CHECK = { name: "independent-check", app: "github-actions" };
const TIMEOUT_MINUTES = 30;
const SWEEP_MS = 5 * 60_000;

let clock: FakeClock;
let github: FakeGitHub;
let runner: FakeRunner;
let ledger: FakeLedger;
let core: FactoryCore;

function setUp(entry: Omit<TargetRepoEntry, "repo"> = { autonomous: true, requiredChecks: [CHECK], requiredCheckTimeoutMinutes: TIMEOUT_MINUTES }) {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  github = new FakeGitHub(clock);
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: MAIN_TIP });
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  core = createFactoryCore({ github, runner, ledger, clock }, { targets: defineTargetRepos([{ repo: REPO, ...entry }]) });
}

function latest(ticket: number) {
  const start = runner.started.filter((s) => s.ticket === ticket).at(-1);
  if (!start) throw new Error(`no Run for Ticket ${ticket}`);
  return start;
}

async function finish(ticket: number, task: string) {
  const run = latest(ticket);
  expect(run.task).toBe(task);
  await core.runFinished({ runId: run.runId });
  return run;
}

/** A collaborator files the Ticket with a Task label; implement opens the PR, and Verify passes. Review is next. */
async function carryToReview(ticket: number, files: Record<string, string> = { [`src/t${ticket}.ts`]: "fixed" }) {
  github.fileTicket({ repo: REPO, number: ticket, title: `Ticket ${ticket}`, author: COLLABORATOR, at: clock.now(), labels: ["agent:implement"] });
  clock.advance(30_000);
  await core.poll();
  const implement = latest(ticket);
  github.defineCommit({ repo: REPO, sha: runner.commitFor(implement.runId), files });
  await finish(ticket, "implement");
  await finish(ticket, "verify");
  expect(latest(ticket).task).toBe("review");
  return { head: runner.commitFor(implement.runId), pr: github.pullRequests.find((p) => p.head === `agent/${ticket}`)! };
}

/** GitHub Actions reports the check on `sha`. */
function ci(sha: string, conclusion: string | undefined, app = CHECK.app) {
  github.reportCheckRun({ repo: REPO, headSha: sha, name: CHECK.name, app, status: conclusion === undefined ? "pending" : "completed", ...(conclusion ? { conclusion } : {}), url: `https://github.com/${REPO}/actions/runs/${sha}` });
}

function outcomeOf(runId: string) {
  return ledger.outcomes.filter((o) => o.runId === runId).at(-1)?.outcome;
}

async function sweepAfter(ms: number) {
  clock.advance(ms);
  return core.sweep();
}

const merged = () => github.fastForwards.filter((f) => f.accepted).map((f) => f.sha);

describe("a repo with no required independent check", () => {
  beforeEach(() => setUp({ autonomous: true }));

  it("merges on Verify and review alone, as before, reading no check runs", async () => {
    const { head } = await carryToReview(42);

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("merged");
    expect(merged()).toEqual([head]);
    expect(github.checkRunReads).toEqual([]);
  });
});

describe("a repo that requires an independent check (ADR-0019)", () => {
  beforeEach(() => setUp());

  it("merges a PR whose check already passed on the reviewed commit, at the cost of one read", async () => {
    const { head } = await carryToReview(42);
    ci(head, "success");

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("merged");
    expect(merged()).toEqual([head]);
    expect(github.checkRunReads).toEqual([{ repo: REPO, sha: head, name: CHECK.name }]);
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("waits for a check still running, holding the lane's turn and starting no Run, then merges when a sweep finds it passed", async () => {
    const { head, pr } = await carryToReview(42);
    ci(head, undefined);
    const startedBefore = runner.started.length;

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("checks-pending");
    expect(merged()).toEqual([]);
    expect(github.pullRequests.find((p) => p.number === pr.number)).toMatchObject({ draft: true }); // nothing written yet
    expect(await ledger.mergeTurn(REPO)).toMatchObject({ entry: { ticket: 42, headSha: head }, runId: review.runId });
    expect(await ledger.listRunning()).toEqual([]); // no slot held while it waits

    await sweepAfter(SWEEP_MS); // still running: nothing changes
    expect(merged()).toEqual([]);
    expect(await ledger.mergeTurn(REPO)).toMatchObject({ runId: review.runId });

    ci(head, "success");
    await sweepAfter(SWEEP_MS);

    expect(merged()).toEqual([head]);
    expect(github.ticketComments(REPO, 42).at(-1)).toContain(`merged PR #${pr.number}`);
    expect(github.pullRequests.find((p) => p.number === pr.number)).toMatchObject({ draft: false });
    expect(await ledger.listMergeLanes()).toEqual([]);
    expect(runner.started).toHaveLength(startedBefore); // waiting cost no Run
  });

  it("treats a check that hasn't reported at all like one still running", async () => {
    const { head } = await carryToReview(42);

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("checks-pending");
    ci(head, "success");
    await sweepAfter(SWEEP_MS);
    expect(merged()).toEqual([head]);
  });

  it("doesn't count a check of that name from any other App, the factory's own included", async () => {
    const { head } = await carryToReview(42);
    ci(head, "success", FACTORY_APP_SLUG);
    ci(head, "success", "some-other-app");

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("checks-pending");
    expect(merged()).toEqual([]);
  });

  it("hands a PR whose check failed to a human, with the check's link, instead of merging or reworking it", async () => {
    const { head, pr } = await carryToReview(42);
    ci(head, "failure");
    const startedBefore = runner.started.length;

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("checks-failed");
    expect(merged()).toEqual([]);
    expect(runner.started).toHaveLength(startedBefore); // no rework: Verify and the check disagree, and a human looks
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(github.pullRequestLabels(REPO, pr.number)).toContain("factory:needs-human-merge");
    expect(github.pullRequests.find((p) => p.number === pr.number)).toMatchObject({ draft: false });
    const comment = github.ticketComments(REPO, 42).at(-1)!;
    expect(comment).toContain(`didn't merge PR #${pr.number}`);
    expect(comment).toContain("`independent-check` from github-actions concluded `failure`");
    expect(comment).toContain(`https://github.com/${REPO}/actions/runs/${head}`);
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it.each(["cancelled", "skipped", "neutral", "timed_out"])("counts a check that concluded %s as failed: only success merges", async (conclusion) => {
    const { head } = await carryToReview(42);
    ci(head, conclusion);

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("checks-failed");
    expect(merged()).toEqual([]);
  });

  it("hands a PR to a human when its check fails while it waits", async () => {
    const { head } = await carryToReview(42);
    ci(head, undefined);
    await finish(42, "review");

    ci(head, "failure");
    await sweepAfter(SWEEP_MS);

    expect(merged()).toEqual([]);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("hands a PR to a human when its check hasn't passed within the repo's timeout", async () => {
    const { head } = await carryToReview(42);
    ci(head, undefined);
    await finish(42, "review");

    for (let t = SWEEP_MS; t < TIMEOUT_MINUTES * 60_000; t += SWEEP_MS) await sweepAfter(SWEEP_MS);
    expect(github.ticketLabels(REPO, 42)).not.toContain("ready-for-human"); // not yet: 25 minutes
    await sweepAfter(SWEEP_MS);

    expect(merged()).toEqual([]);
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(github.ticketComments(REPO, 42).at(-1)).toContain(`within ${TIMEOUT_MINUTES} minutes`);
    expect(github.ticketComments(REPO, 42).at(-1)).toContain("is still running");
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("never reports a Ticket it merged or escalated while waiting as stranded (#38)", async () => {
    const a = await carryToReview(42);
    const b = await carryToReview(43);
    ci(a.head, undefined);
    ci(b.head, undefined);
    await finish(42, "review");
    await finish(43, "review"); // waits behind 42
    ci(a.head, "success");
    await sweepAfter(SWEEP_MS); // 42 merges; 43's head no longer sits on main, so the lane merges main in for it
    const laneVerify = latest(43);
    expect(laneVerify).toMatchObject({ task: "verify", triggers: [expect.objectContaining({ mergeLane: true })] });
    await finish(43, "verify");
    await sweepAfter(TIMEOUT_MINUTES * 60_000); // 43's merge commit never gets its check: escalated

    expect(github.ticketLabels(REPO, 43)).toContain("ready-for-human");
    const summary = await sweepAfter(STRANDED_AFTER_MS + 60_000);
    expect(summary.stranded).toBeUndefined();
  });

  it("does nothing more if the waiting review's end is delivered twice, and merges if the repeat finds the check passed", async () => {
    const { head } = await carryToReview(42);
    ci(head, undefined);
    const review = await finish(42, "review");
    const startedBefore = runner.started.length;

    await core.runFinished({ runId: review.runId });
    expect(merged()).toEqual([]);
    expect(await ledger.mergeTurn(REPO)).toMatchObject({ runId: review.runId });

    ci(head, "success");
    await core.runFinished({ runId: review.runId });
    expect(merged()).toEqual([head]);
    expect(await ledger.listMergeLanes()).toEqual([]);
    expect(runner.started).toHaveLength(startedBefore);
    const summary = await sweepAfter(STRANDED_AFTER_MS + 60_000);
    expect(summary.stranded).toBeUndefined();
  });

  it("drops a PR that a human closed while it waited, without merging it", async () => {
    const { head, pr } = await carryToReview(42);
    ci(head, undefined);
    await finish(42, "review");
    github.closePullRequest({ repo: REPO, number: pr.number });
    ci(head, "success");

    await sweepAfter(SWEEP_MS);

    expect(merged()).toEqual([]);
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("keeps a waiting PR first in line when main moves, and checks the merge commit the lane verifies next, not the PR head", async () => {
    const { head } = await carryToReview(42);
    ci(head, undefined);
    await finish(42, "review");
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" }); // a human merge lands while it waits
    ci(head, "success");

    await sweepAfter(SWEEP_MS);

    expect(merged()).toEqual([]); // head no longer sits on main
    const laneVerify = latest(42);
    const mergeCommit = github.branchHead(REPO, "agent/42")!;
    expect(laneVerify).toMatchObject({ task: "verify", headSha: mergeCommit, triggers: [expect.objectContaining({ mergeLane: true })] });

    await finish(42, "verify");
    expect(outcomeOf(laneVerify.runId)).toBe("checks-pending"); // the PR head's pass doesn't cover the merge commit
    ci(mergeCommit, "success");
    await sweepAfter(SWEEP_MS);
    expect(merged()).toEqual([mergeCommit]);
  });
});

describe("the merge lane with a required independent check (ADR-0019)", () => {
  beforeEach(() => setUp());

  it("holds the turn while a lane Verify's merge commit waits for its check, so the next PR waits too, then moves on", async () => {
    const a = await carryToReview(42);
    const b = await carryToReview(43);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(42, "review"); // main moved: the lane merges main in and starts a lane Verify
    await finish(43, "review"); // waits behind 42
    const verify42 = latest(42);
    const merge42 = github.branchHead(REPO, "agent/42")!;
    expect(verify42).toMatchObject({ task: "verify", headSha: merge42 });

    await finish(42, "verify");

    expect(outcomeOf(verify42.runId)).toBe("checks-pending");
    expect(github.checkRuns(REPO, merge42)).toEqual([expect.objectContaining({ name: "factory/verify", conclusion: "success" })]);
    expect(await ledger.mergeTurn(REPO)).toMatchObject({ entry: { ticket: 42 }, runId: verify42.runId });
    expect(latest(43).task).toBe("review"); // 43 has no lane Verify yet: the turn is 42's
    expect(github.baseMerges.map((m) => m.branch)).toEqual(["agent/42"]);

    ci(merge42, "success");
    await sweepAfter(SWEEP_MS);

    expect(merged()).toEqual([merge42]);
    const verify43 = latest(43);
    expect(verify43).toMatchObject({ task: "verify", triggers: [expect.objectContaining({ mergeLane: true })] });
    ci(verify43.headSha!, "success");
    await finish(43, "verify");
    expect(merged()).toEqual([merge42, verify43.headSha]);
    expect(github.branchHistory(REPO, "main")).toEqual(expect.arrayContaining([a.head, b.head, "main-2"]));
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("lets the next PR in line go once a lane PR's check fails", async () => {
    await carryToReview(42);
    await carryToReview(43);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(42, "review");
    await finish(43, "review");
    const merge42 = github.branchHead(REPO, "agent/42")!;
    ci(merge42, "failure");

    const verify42 = await finish(42, "verify");

    expect(outcomeOf(verify42.runId)).toBe("checks-failed");
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(latest(43)).toMatchObject({ task: "verify", triggers: [expect.objectContaining({ mergeLane: true })] });
  });

  it("finishes a lane Verify that failed after recording its wait, once its check passes (ADR-0015)", async () => {
    await carryToReview(42);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(42, "review");
    const verify = await finish(42, "verify");
    expect(outcomeOf(verify.runId)).toBe("checks-pending");
    const merge = github.branchHead(REPO, "agent/42")!;
    ci(merge, "success");

    await core.runFailed({ runId: verify.runId }); // the workflow failed after runFinished recorded the wait

    expect(merged()).toEqual([merge]);
    expect(await ledger.listMergeLanes()).toEqual([]);
  });
});
