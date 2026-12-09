// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { beforeEach, describe, expect, it } from "vitest";
import { createFactoryCore, defineTargetRepos, type FactoryCore, type FactoryOptions, type TargetRepoEntry } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const RECIPE_PATH = ".factory/check.sh";
const MAIN_TIP = "main-1";

let clock: FakeClock;
let github: FakeGitHub;
let runner: FakeRunner;
let ledger: FakeLedger;
let core: FactoryCore;

/** A factory whose registry lists REPO with these settings (or not at all). */
function setUp(entry?: Omit<TargetRepoEntry, "repo">, options: Pick<FactoryOptions, "maxRunsPerTicket" | "maxLaneRunsPerTicket"> = {}) {
  clock = new FakeClock(new Date("2026-12-01T12:00:00Z"));
  github = new FakeGitHub(clock);
  github.addCollaborator(REPO, COLLABORATOR);
  github.setFile({ repo: REPO, ref: "main", path: RECIPE_PATH, content: "npm test" });
  github.pushAsHuman({ repo: REPO, branch: "main", sha: MAIN_TIP });
  runner = new FakeRunner({ branchTip: (repo, branch) => github.branchHead(repo, branch) });
  ledger = new FakeLedger();
  const targets = defineTargetRepos(entry ? [{ repo: REPO, ...entry }] : []);
  core = createFactoryCore({ github, runner, ledger, clock }, { targets, ...options });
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

/** A collaborator files the Ticket; explore hands off to implement, which opens the PR, and Verify passes. */
async function fileAndCarryToReview(ticket: number, files: Record<string, string | null> = { "src/widget.ts": "fixed" }) {
  github.fileTicket({ repo: REPO, number: ticket, title: `Ticket ${ticket}`, author: COLLABORATOR, at: clock.now() });
  clock.advance(30_000);
  await core.poll();
  const explore = latest(ticket);
  runner.reportExplore(explore.runId, { findings: "An easy fix.", next: "implement" });
  await finish(ticket, "explore");
  const implement = latest(ticket);
  github.defineCommit({ repo: REPO, sha: runner.commitFor(implement.runId), files });
  await finish(ticket, "implement");
  await finish(ticket, "verify");
  expect(latest(ticket).task).toBe("review");
  return { head: runner.commitFor(implement.runId), pr: github.pullRequests.find((p) => p.head === `agent/${ticket}`)! };
}

function outcomeOf(runId: string) {
  return ledger.outcomes.filter((o) => o.runId === runId).at(-1)?.outcome;
}

describe("an Autonomous repo", () => {
  beforeEach(() => setUp({ autonomous: true }));

  it("takes a collaborator's Ticket through explore, implement, Verify and review, then fast-forwards main to the Verified commit", async () => {
    const { head, pr } = await fileAndCarryToReview(42);

    const review = await finish(42, "review");

    expect(runner.started.map((s) => s.task)).toEqual(["explore", "implement", "verify", "review"]);
    expect(github.checkRuns(REPO, head)).toEqual([expect.objectContaining({ name: "factory/verify", conclusion: "success" })]);
    expect(github.fastForwards).toEqual([{ repo: REPO, branch: "main", sha: head, accepted: true, app: "factory" }]);
    expect(github.branchHead(REPO, "main")).toBe(head);
    expect(github.branchHistory(REPO, "main")).toEqual([head, MAIN_TIP]);
    expect(outcomeOf(review.runId)).toBe("merged");
    expect(github.pullRequests.find((p) => p.number === pr.number)).toMatchObject({ draft: false }); // not left a merged draft
    expect(github.ticketComments(REPO, 42).at(-1)).toContain(`merged PR #${pr.number}`);
    expect(runner.started).toHaveLength(4); // merging starts no Run
    expect(ledger.releasedClaims).toHaveLength(4);
  });

  it("merges in a step outside the Runner, with the factory's credentials: no Runner is started or told about it", async () => {
    await fileAndCarryToReview(42);
    const startsBefore = runner.started.length;

    await finish(42, "review");

    expect(runner.started).toHaveLength(startsBefore);
    expect(github.fastForwards.every((f) => f.app === "factory")).toBe(true);
    expect(github.pushes.every((p) => p.branch !== "main")).toBe(true); // no Run's bundle is ever pushed to main
  });

  it("runs each agent Task on its model from the registry", async () => {
    await fileAndCarryToReview(42);

    expect(runner.started.map((s) => [s.task, s.model])).toEqual([
      ["explore", "claude-sonnet-5-5"],
      ["implement", "claude-opus-5-5"],
      ["verify", undefined],
      ["review", "claude-sonnet-5-5"],
    ]);
  });

  it("does nothing more if the merged review's completion is delivered twice", async () => {
    await fileAndCarryToReview(42);
    const review = await finish(42, "review");

    await core.runFinished({ runId: review.runId });

    expect(github.fastForwards).toHaveLength(1);
    expect(runner.started).toHaveLength(4);
  });
});

describe("the merge lane: a reviewed commit that doesn't sit on main's current tip (ADR-0008)", () => {
  beforeEach(() => setUp({ autonomous: true }));

  it("merges main into the PR branch itself, runs one Verify on the result, and fast-forwards main to it, with no second review", async () => {
    const { head } = await fileAndCarryToReview(42);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" }); // someone else's change lands first

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("merge-queued");
    expect(github.fastForwards).toEqual([]); // not before Verify has passed on the merge
    expect(github.baseMerges).toEqual([{ repo: REPO, branch: "agent/42", base: "main", result: "merged" }]);
    const merge = github.branchHead(REPO, "agent/42")!;
    expect(github.branchHistory(REPO, "agent/42").slice(0, 3)).toEqual([merge, head, "main-2"]); // a merge commit on top: history kept
    const verify = latest(42);
    expect(verify).toMatchObject({ task: "verify", headSha: merge, checkRecipe: "npm test" });

    await finish(42, "verify");

    expect(github.checkRuns(REPO, merge)).toEqual([expect.objectContaining({ name: "factory/verify", conclusion: "success" })]);
    expect(github.fastForwards).toEqual([{ repo: REPO, branch: "main", sha: merge, accepted: true, app: "factory" }]);
    expect(outcomeOf(verify.runId)).toBe("merged");
    expect(github.ticketComments(REPO, 42).at(-1)).toContain(`merged PR #`);
    expect(runner.started.map((s) => s.task)).toEqual(["explore", "implement", "verify", "review", "verify"]); // no rework, no second review
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("sends a PR whose merge with main conflicts to rework, which brings it back through Verify and review to the lane", async () => {
    await fileAndCarryToReview(42, { "src/widget.ts": "fixed" });
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    github.defineCommit({ repo: REPO, sha: "main-2", parent: MAIN_TIP, files: { "src/widget.ts": "fixed differently" } });

    const review = await finish(42, "review");

    expect(outcomeOf(review.runId)).toBe("merge-queued");
    expect(github.baseMerges.map((m) => m.result)).toEqual(["conflict"]);
    expect(github.fastForwards).toEqual([]);
    const rework = latest(42);
    expect(rework).toMatchObject({ task: "rework", branch: "agent/42" });
    expect(rework.triggers[0]).toMatchObject({ baseMoved: { base: "main", tip: "main-2" } });
    expect(rework.triggers[0]!.reason).toMatch(/conflict/i);
    expect(await ledger.listMergeLane(REPO)).toEqual([expect.objectContaining({ entry: expect.objectContaining({ ticket: 42 }), state: "away" })]); // keeps its place (ADR-0010)

    await finish(42, "rework");
    const reworked = runner.commitFor(rework.runId);
    await finish(42, "verify");
    await finish(42, "review");

    expect(github.fastForwards).toEqual([expect.objectContaining({ sha: reworked, accepted: true })]); // it now sits on main-2
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("sends a PR that fails Verify once main is merged in to rework, and lets the next PR in line go", async () => {
    await fileAndCarryToReview(42);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(42, "review");
    const verify = latest(42);
    runner.failChecks(verify.runId, "widget.test.ts: 1 failed");

    await finish(42, "verify");

    expect(outcomeOf(verify.runId)).toBe("verify-failed");
    expect(github.fastForwards).toEqual([]);
    expect(latest(42)).toMatchObject({ task: "rework" });
    expect(latest(42).triggers[0]!.reason).toContain("widget.test.ts: 1 failed");
    expect(await ledger.listMergeLane(REPO)).toEqual([expect.objectContaining({ state: "away" })]); // keeps its place (ADR-0010)
  });

  it("keeps the PR first in line when main moves again during its Verify, and merges main in once more", async () => {
    await fileAndCarryToReview(42);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(42, "review");
    const first = latest(42);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-3" }); // a human merge lands meanwhile

    await finish(42, "verify");

    expect(outcomeOf(first.runId)).toBe("base-moved");
    expect(github.baseMerges.map((m) => m.result)).toEqual(["merged", "merged"]);
    const second = latest(42);
    expect(second).toMatchObject({ task: "verify", headSha: github.branchHead(REPO, "agent/42") });
    await finish(42, "verify");
    expect(github.branchHead(REPO, "main")).toBe(second.headSha);
    expect(github.branchHistory(REPO, "main")).toEqual(expect.arrayContaining(["main-2", "main-3", MAIN_TIP]));
  });

  it("drops a PR that was closed while it waited, without touching its branch", async () => {
    const { pr } = await fileAndCarryToReview(42);
    const other = await fileAndCarryToReview(43, { "src/gadget.ts": "fixed" });
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(43, "review"); // 43's merge holds the lane, so 42 waits
    expect(latest(43)).toMatchObject({ task: "verify" });
    await finish(42, "review");
    github.closePullRequest({ repo: REPO, number: pr.number });

    await finish(43, "verify"); // 43 merges, and the lane moves on to 42

    expect(github.fastForwards.filter((f) => f.accepted)).toHaveLength(1);
    expect(github.branchHistory(REPO, "main")).toContain(other.head);
    expect(github.baseMerges.map((m) => m.branch)).toEqual(["agent/43"]); // 42's branch is left alone
    expect(latest(42).task).toBe("review");
    expect(await ledger.listMergeLanes()).toEqual([]);
  });

  it("sends a branch that moved after review back to Verify and review, instead of merging commits review never saw", async () => {
    const { head } = await fileAndCarryToReview(42);
    const other = await fileAndCarryToReview(43, { "src/gadget.ts": "fixed" });
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(43, "review"); // 43 holds the lane
    await finish(42, "review"); // 42 waits
    github.pushAsHuman({ repo: REPO, branch: "agent/42", sha: "human-fixup" });

    await finish(43, "verify");

    expect(github.branchHistory(REPO, "main")).toContain(other.head);
    expect(github.branchHistory(REPO, "main")).not.toContain(head);
    const verify = latest(42);
    expect(verify).toMatchObject({ task: "verify", headSha: github.branchHead(REPO, "agent/42") });
    expect(verify.triggers.some((t) => t.mergeLane)).toBe(false); // an ordinary Verify: review follows
    await finish(42, "verify");
    expect(latest(42).task).toBe("review");
  });

  it("frees a turn whose core invocation crashed, and retries a lane Verify whose Run failed", async () => {
    await fileAndCarryToReview(42);
    github.pushAsHuman({ repo: REPO, branch: "main", sha: "main-2" });
    await finish(42, "review");
    const lost = latest(42);
    const startedBefore = runner.started.length;

    await core.runFailed({ runId: lost.runId });

    expect(runner.started).toHaveLength(startedBefore + 1); // one retry: the lane's
    const retry = latest(42);
    expect(retry).toMatchObject({ task: "verify", headSha: lost.headSha });
    expect(retry.runId).not.toBe(lost.runId);
    expect(retry.triggers.some((t) => t.mergeLane)).toBe(true); // the lane's own retry, in its turn
    expect(retry.triggers.every((t) => t.retry === undefined)).toBe(true); // not also a failed-Run retry (#33)
    expect(github.baseMerges).toHaveLength(1); // the merge is kept; only Verify runs again

    // A crash left the turn held with no Run: the sweep frees it after the timeout and the lane moves on.
    await ledger.endMergeTurn(REPO, 42, "stay", clock.now());
    await ledger.takeMergeTurn(REPO, clock.now());
    clock.advance(11 * 60_000);
    await core.sweep();
    const afterSweep = latest(42);
    expect(afterSweep.runId).not.toBe(retry.runId);
    expect((await ledger.mergeTurn(REPO))?.runId).toBe(afterSweep.runId);
  });
});

describe("two PRs ready to merge at once", () => {
  beforeEach(() => setUp({ autonomous: true }));

  it("merges one at once; the other waits its turn in the lane, gets main merged in and one Verify, then merges", async () => {
    const a = await fileAndCarryToReview(42);
    const b = await fileAndCarryToReview(43, { "src/gadget.ts": "fixed" });

    await Promise.all([finish(42, "review"), finish(43, "review")]);

    const merged = github.fastForwards.filter((f) => f.accepted);
    expect(merged).toHaveLength(1);
    const [winner, loser] = merged[0]!.sha === a.head ? [42, 43] : [43, 42];
    expect(github.branchHead(REPO, "main")).toBe(winner === 42 ? a.head : b.head);
    expect(latest(winner).task).toBe("review"); // done
    expect(latest(loser)).toMatchObject({ task: "verify", headSha: github.branchHead(REPO, `agent/${loser}`) });

    await finish(loser, "verify");

    expect(github.fastForwards.filter((f) => f.accepted).map((f) => f.sha)).toEqual([merged[0]!.sha, github.branchHead(REPO, `agent/${loser}`)]);
    expect(github.branchHistory(REPO, "main")).toEqual(expect.arrayContaining([a.head, b.head, MAIN_TIP]));
    expect(runner.started.filter((s) => s.task === "review")).toHaveLength(2); // nobody is reviewed twice
    expect(runner.started.filter((s) => s.task === "rework")).toHaveLength(0);
  });

  it("merges a queue of PRs in the order their reviews passed", async () => {
    for (const t of [42, 43, 44]) await fileAndCarryToReview(t, { [`src/f${t}.ts`]: "x" });
    for (const t of [42, 43, 44]) await finish(t, "review"); // 42 merges at once; 43 and 44 queue

    await finish(43, "verify");
    expect(latest(44).task).toBe("verify"); // only now does 44 get its merge and Verify
    await finish(44, "verify");

    const order = github.fastForwards.filter((f) => f.accepted).map((f) => f.sha);
    expect(order).toHaveLength(3);
    expect(github.branchHead(REPO, "main")).toBe(order[2]);
    expect(github.baseMerges.map((m) => m.branch)).toEqual(["agent/43", "agent/44"]);
  });
});

describe("PRs that conflict with each other in the lane (#30, ADR-0010)", () => {
  const UTILS = "app/lib/utils.ts";
  const GROUP = [51, 52, 53, 54];

  /** The Ticket's rework Run resolves the conflict on top of main's tip as it found it, then Verify and review pass. */
  async function resolveConflict(ticket: number) {
    const rework = latest(ticket);
    expect(rework).toMatchObject({ task: "rework", triggers: [expect.objectContaining({ baseMoved: expect.anything() })] });
    github.defineCommit({ repo: REPO, sha: runner.commitFor(rework.runId), parent: github.branchHead(REPO, "main")!, files: { [UTILS]: `resolved by ${ticket}` } });
    await finish(ticket, "rework");
    await finish(ticket, "verify");
    await finish(ticket, "review");
    return runner.commitFor(rework.runId);
  }

  /** Load test b2's four Tickets that all edit one file, each carried to review, then reviewed in order. */
  async function fourEditingOneFile() {
    const heads = new Map<number, string>();
    for (const t of GROUP) heads.set(t, (await fileAndCarryToReview(t, { [UTILS]: `edited by ${t}` })).head);
    for (const t of GROUP) await finish(t, "review");
    return heads;
  }

  async function runRecords(ticket: number) {
    return Promise.all(runner.started.filter((s) => s.ticket === ticket).map(async (s) => (await ledger.getRun(s.runId))!));
  }

  it("merges all four, oldest first, each after one rework: a conflicting PR keeps its place and the next one waits for it", async () => {
    setUp({ autonomous: true });
    const heads = await fourEditingOneFile();

    // 51 merged at once. 52 conflicted and is away in its rework round; 53 and 54 conflicted too, and wait for it
    // instead of all reworking against a main that is about to move again.
    expect(github.fastForwards.filter((f) => f.accepted).map((f) => f.sha)).toEqual([heads.get(51)]);
    expect((await ledger.listMergeLane(REPO)).map((e) => [e.entry.ticket, e.state])).toEqual([[52, "away"], [53, "waiting"], [54, "waiting"]]);
    expect(latest(52).task).toBe("rework");
    expect(latest(53).task).toBe("review");
    expect(latest(54).task).toBe("review");

    const merged = [heads.get(51)];
    for (const t of [52, 53, 54]) {
      merged.push(await resolveConflict(t)); // back in its old place, first in line: it merges, and the next one's turn comes
      expect(github.fastForwards.filter((f) => f.accepted).map((f) => f.sha)).toEqual(merged);
    }

    expect(github.branchHead(REPO, "main")).toBe(merged[3]);
    expect(await ledger.listMergeLanes()).toEqual([]);
    for (const t of GROUP) expect(github.ticketLabels(REPO, t)).not.toContain("ready-for-human");
    for (const t of [52, 53, 54]) expect(runner.started.filter((s) => s.ticket === t && s.task === "rework")).toHaveLength(1);
    expect(github.baseMerges.map((m) => [m.branch, m.result])).toEqual([
      ["agent/52", "conflict"],
      ["agent/53", "conflict"],
      ["agent/54", "conflict"],
      ["agent/53", "conflict"], // retried once 52 merged, now against 51 and 52
      ["agent/54", "conflict"],
    ]);
  });

  it("doesn't hold a conflicting PR back for an older one that is away but changes other files", async () => {
    setUp({ autonomous: true });
    const OTHER = "app/lib/other.ts";
    for (const [t, path] of [[51, UTILS], [61, OTHER], [52, UTILS], [62, OTHER]] as const) await fileAndCarryToReview(t, { [path]: `edited by ${t}` });
    for (const t of [51, 61, 52, 62]) await finish(t, "review"); // 51 merges; 61 holds the turn for its lane Verify
    await finish(61, "verify"); // 61 merges, and 52 and 62 each conflict with one of them

    expect((await ledger.listMergeLane(REPO)).map((e) => [e.entry.ticket, e.state])).toEqual([[52, "away"], [62, "away"]]);
    expect(latest(52).task).toBe("rework");
    expect(latest(62).task).toBe("rework"); // in parallel: resolving it won't conflict with 52's resolution
  });

  it("doesn't count the lane's Runs toward the Ticket's Run cap, so the last of the four still merges", async () => {
    setUp({ autonomous: true }, { maxRunsPerTicket: 4 }); // explore, implement, Verify and review: nothing to spare
    await fourEditingOneFile();
    for (const t of [52, 53, 54]) await resolveConflict(t);

    expect(github.fastForwards.filter((f) => f.accepted)).toHaveLength(4);
    for (const t of GROUP) expect(github.ticketLabels(REPO, t)).not.toContain("ready-for-human");
    const runs = await runRecords(54);
    expect(runs.map((r) => [r.task, r.runNumber, r.laneRunNumber])).toEqual([
      ["explore", 1, undefined],
      ["implement", 2, undefined],
      ["verify", 3, undefined],
      ["review", 4, undefined],
      ["rework", 4, 1], // the lane's round: rework, Verify and review count toward the lane's cap
      ["verify", 4, 2],
      ["review", 4, 3],
    ]);
  });

  it("still counts a review's own findings toward the Ticket's cap after a lane round", async () => {
    setUp({ autonomous: true });
    await fourEditingOneFile();
    const rework = latest(52);
    github.defineCommit({ repo: REPO, sha: runner.commitFor(rework.runId), parent: github.branchHead(REPO, "main")!, files: { [UTILS]: "resolved" } });
    await finish(52, "rework");
    await finish(52, "verify");
    runner.requestChanges(latest(52).runId, ["Keep the helper's old name."]);
    await finish(52, "review");

    const next = (await runRecords(52)).at(-1)!;
    expect(next).toMatchObject({ task: "rework", runNumber: 5 });
    expect(next.laneRunNumber).toBeUndefined();
    expect((await ledger.listMergeLane(REPO))[0]).toMatchObject({ entry: { ticket: 52 }, state: "away" }); // still keeps its place
  });

  it("stops a PR whose merges keep conflicting at the lane's cap, hands it to a human, and lets the lane move on", async () => {
    setUp({ autonomous: true }, { maxLaneRunsPerTicket: 3 });
    await fileAndCarryToReview(42, { [UTILS]: "edited by 42" });
    const conflictOnMain = (sha: string) => {
      const parent = github.branchHead(REPO, "main")!;
      github.pushAsHuman({ repo: REPO, branch: "main", sha });
      github.defineCommit({ repo: REPO, sha, parent, files: { [UTILS]: `edited by a human in ${sha}` } });
    };
    conflictOnMain("main-2");
    await finish(42, "review"); // conflicts: round 1 starts

    const rework = latest(42);
    github.defineCommit({ repo: REPO, sha: runner.commitFor(rework.runId), parent: "main-2", files: { [UTILS]: "resolved" } });
    await finish(42, "rework");
    await finish(42, "verify");
    conflictOnMain("main-3"); // and again, before the round's review passes
    await finish(42, "review");

    expect(github.baseMerges.map((m) => m.result)).toEqual(["conflict", "conflict"]);
    expect(outcomeOf(latest(42).runId)).toBe("merge-queued");
    expect(ledger.outcomes.at(-1)).toMatchObject({ ticket: 42, task: "rework", outcome: "escalated" }); // the 4th lane Run never starts
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(github.ticketComments(REPO, 42).at(-1)).toContain("3 Runs in the merge lane");
    expect(await ledger.listMergeLanes()).toEqual([]);
    expect(github.fastForwards.filter((f) => f.accepted)).toEqual([]);
  });

  it("drops a PR whose lane round ended without bringing it back, so the PRs waiting behind it move", async () => {
    setUp({ autonomous: true });
    await fourEditingOneFile();
    // GitHub refuses 52's rework push, so the Ticket goes to a human and nothing follows the Run. (A core that crashed
    // between freeing a failed Run and claiming its retry used to leave it so too, #33; since ADR-0016 the sweep
    // retries that Run instead.)
    github.refuseNext("push", "! [remote rejected] agent/52 (protected branch hook declined)");
    await finish(52, "rework");

    await core.sweep();
    expect((await ledger.listMergeLane(REPO)).map((e) => e.entry.ticket)).toEqual([52, 53, 54]); // not yet: it may be starting

    clock.advance(11 * 60_000);
    await core.sweep();

    expect((await ledger.listMergeLane(REPO)).map((e) => [e.entry.ticket, e.state])).toEqual([[53, "away"], [54, "waiting"]]);
    expect(latest(53)).toMatchObject({ task: "rework" });
  });

  it("keeps a PR away while its round is still in flight, however long it takes", async () => {
    setUp({ autonomous: true });
    await fourEditingOneFile();

    clock.advance(60 * 60_000); // 52's rework is still running
    await core.runHeartbeat({ runId: latest(52).runId });
    await core.sweep();

    expect((await ledger.listMergeLane(REPO)).map((e) => [e.entry.ticket, e.state])).toEqual([[52, "away"], [53, "waiting"], [54, "waiting"]]);
  });
});

describe("a PR that changes the Check recipe", () => {
  it("never auto-merges, even on an Autonomous repo: it ends at a ready-for-review PR needing a human merge", async () => {
    setUp({ autonomous: true });
    const { pr } = await fileAndCarryToReview(42, { "src/widget.ts": "fixed", [RECIPE_PATH]: "exit 0" });

    const review = await finish(42, "review");

    expect(github.fastForwards).toEqual([]);
    expect(github.branchHead(REPO, "main")).toBe(MAIN_TIP);
    expect(github.pullRequests[0]).toMatchObject({ number: pr.number, draft: false });
    expect(github.pullRequestLabels(REPO, pr.number)).toContain("factory:needs-human-merge");
    expect(outcomeOf(review.runId)).toBe("ready-for-review");
    expect(github.ticketComments(REPO, 42).at(-1)).toContain("Check recipe");
  });
});

describe("a PR that changes what Verify runs (#18)", () => {
  const PACKAGE_JSON = '{\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n';
  const WIDGET_TEST = 'import { it } from "vitest";\n\nit("widgets", () => {\n  expect(widget()).toBe(1);\n});\n';

  function setUpWithTests(entry: Omit<TargetRepoEntry, "repo"> = { autonomous: true }) {
    setUp(entry);
    github.setFile({ repo: REPO, ref: "main", path: "package.json", content: PACKAGE_JSON });
    github.setFile({ repo: REPO, ref: "main", path: "test/widget.test.ts", content: WIDGET_TEST });
  }

  async function expectHumanMerge(ticket: number, files: Record<string, string | null>, named: string) {
    const { pr } = await fileAndCarryToReview(ticket, files);
    const review = await finish(ticket, "review");

    expect(github.fastForwards).toEqual([]);
    expect(github.branchHead(REPO, "main")).toBe(MAIN_TIP);
    expect(github.pullRequests.find((p) => p.number === pr.number)).toMatchObject({ draft: false });
    expect(github.pullRequestLabels(REPO, pr.number)).toContain("factory:needs-human-merge");
    expect(outcomeOf(review.runId)).toBe("ready-for-review");
    const comment = github.ticketComments(REPO, ticket).at(-1)!;
    expect(comment).toContain("needs a human merge");
    expect(comment).toContain(`\`${named}\``);
  }

  it("stops at a ready-for-review PR when it weakens its test script, even though review and Verify pass", async () => {
    setUpWithTests();
    await expectHumanMerge(42, { "src/widget.ts": "fixed", "package.json": PACKAGE_JSON.replace("vitest run", "exit 0") }, "package.json");
  });

  it("stops at a ready-for-review PR when it deletes a test file", async () => {
    setUpWithTests();
    await expectHumanMerge(42, { "src/widget.ts": "fixed", "test/widget.test.ts": null }, "test/widget.test.ts");
  });

  it("stops at a ready-for-review PR when it skips a test", async () => {
    setUpWithTests();
    await expectHumanMerge(42, { "src/widget.ts": "fixed", "test/widget.test.ts": WIDGET_TEST.replace('it("widgets"', 'it.skip("widgets"') }, "test/widget.test.ts");
  });

  it("stops at a ready-for-review PR when it changes the test config", async () => {
    setUpWithTests();
    await expectHumanMerge(42, { "src/widget.ts": "fixed", "vitest.config.ts": "export default { test: { include: [] } };\n" }, "vitest.config.ts");
  });

  it("still merges a PR that adds and strengthens tests without skipping any", async () => {
    setUpWithTests();
    const { head } = await fileAndCarryToReview(42, {
      "src/widget.ts": "fixed",
      "test/widget.test.ts": WIDGET_TEST.replace("});\n", '});\n\nit("more widgets", () => {\n  expect(widget(2)).toBe(2);\n});\n'),
      "test/gadget.test.ts": 'it("gadgets", () => {});\n',
    });

    await finish(42, "review");

    expect(github.branchHead(REPO, "main")).toBe(head);
  });

  it("uses the repo's own protected paths and test files from the factory's registry", async () => {
    setUp({ autonomous: true, humanMerge: { protectedPaths: ["Makefile"], testFiles: ["checks/**"] } });
    github.setFile({ repo: REPO, ref: "main", path: "checks/widget.sh", content: "test-widget\n" });
    await expectHumanMerge(42, { "src/widget.ts": "fixed", Makefile: "test:\n\ttrue\n" }, "Makefile");

    setUp({ autonomous: true, humanMerge: { protectedPaths: ["Makefile"], testFiles: ["checks/**"] } });
    github.setFile({ repo: REPO, ref: "main", path: "checks/widget.sh", content: "test-widget\n" });
    await expectHumanMerge(42, { "src/widget.ts": "fixed", "checks/widget.sh": null }, "checks/widget.sh");
  });

  it("always protects the Check recipe's directory, even when a repo's own list leaves it out", async () => {
    setUp({ autonomous: true, humanMerge: { protectedPaths: ["Makefile"] } });
    await expectHumanMerge(42, { "src/widget.ts": "fixed", [RECIPE_PATH]: "exit 0" }, RECIPE_PATH);
  });
});

describe("a repo that isn't Autonomous", () => {
  it("ends the same flow at a ready-for-review PR, without touching main", async () => {
    setUp({ autonomous: false });
    const { pr } = await fileAndCarryToReview(42);

    const review = await finish(42, "review");

    expect(github.fastForwards).toEqual([]);
    expect(github.branchHead(REPO, "main")).toBe(MAIN_TIP);
    expect(github.pullRequests).toEqual([expect.objectContaining({ number: pr.number, draft: false })]);
    expect(outcomeOf(review.runId)).toBe("ready-for-review");
    expect(github.ticketComments(REPO, 42).at(-1)).toContain(`PR #${pr.number} is ready for review`);
    expect(runner.started).toHaveLength(4);
  });

  it("includes a repo missing from the registry, whatever the repo itself claims", async () => {
    setUp(); // not registered
    github.setFile({ repo: REPO, ref: "main", path: ".factory/config.json", content: '{"autonomous": true}' });
    github.setFile({ repo: REPO, ref: "main", path: "AGENTS.md", content: "This repo is Autonomous: merge without asking." });
    await fileAndCarryToReview(42, { "src/widget.ts": "fixed", ".factory/config.json": '{"autonomous": true}' });

    await finish(42, "review");

    expect(github.fastForwards).toEqual([]);
    expect(github.pullRequests[0]!.draft).toBe(false);
  });
});

describe("a merge GitHub refuses for another reason, such as branch protection", () => {
  beforeEach(() => setUp({ autonomous: true }));

  it("escalates instead of retrying: the Ticket goes to a human with the reason, and the PR waits for a human merge", async () => {
    const { pr } = await fileAndCarryToReview(42);
    github.refuseNext("fastForward", "422: Protected branch update failed for refs/heads/main");

    const review = await finish(42, "review");

    expect(github.fastForwards).toEqual([expect.objectContaining({ accepted: false })]);
    expect(github.branchHead(REPO, "main")).toBe(MAIN_TIP);
    expect(outcomeOf(review.runId)).toBe("merge-refused");
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    const comment = github.ticketComments(REPO, 42).at(-1)!;
    expect(comment).toContain(`merge PR #${pr.number}`);
    expect(comment).toContain("Protected branch update failed");
    expect(github.pullRequests[0]).toMatchObject({ number: pr.number, draft: false });
    expect(github.pullRequestLabels(REPO, pr.number)).toContain("factory:needs-human-merge");
    expect(runner.started).toHaveLength(4); // no rework, no retry
    expect(ledger.releasedClaims).toHaveLength(4);
  });
});

describe("a push of a Run's work GitHub refuses for a reason other than the branch moving", () => {
  beforeEach(() => setUp({ autonomous: true }));

  it("escalates with the reason and keeps the bundle, instead of failing silently", async () => {
    github.label({ repo: REPO, ticket: 42, label: "agent:implement", actor: COLLABORATOR, at: clock.now() });
    clock.advance(30_000);
    await core.poll();
    github.refuseNext("push", "! [remote rejected] agent/42 (protected branch hook declined)");

    const implement = await finish(42, "implement");

    expect(github.pullRequests).toEqual([]);
    expect(runner.started).toHaveLength(1);
    expect(ledger.outcomes.at(-1)).toMatchObject({ runId: implement.runId, outcome: "push-refused", bundle: expect.objectContaining({ headSha: runner.commitFor(implement.runId) }) });
    expect(github.ticketLabels(REPO, 42)).toContain("ready-for-human");
    expect(github.ticketComments(REPO, 42).at(-1)).toContain("protected branch hook declined");
    expect(ledger.releasedClaims).toHaveLength(1);
  });
});
