// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Shared GitHub contract: the in-memory fake and the GitHub App adapter must both pass it.
// It drives GitHub only through the port, plus a fixture that builds commits the way a Runner would (as bundles).
// Against real GitHub it spends write budget (four scratch branches, a draft PR, a comment, a label, a check run, and reads it back), so
// run it sparingly. It fast-forwards and merges only its own scratch branches, never main.
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import type { ActivityListing, Bundle, GitHubEvent, GitHubPort } from "../../src/core/ports.js";

export interface GitHubContractFixture {
  readonly github: GitHubPort;
  readonly repo: string;
  /** An open Ticket in `repo` the suite may comment on and label. */
  readonly ticket: number;
  /** Has write access to `repo`. */
  readonly collaborator: string;
  /** An existing GitHub user without write access to `repo`. */
  readonly outsider: string;
  /** The login GitHub records for the factory's own writes. */
  readonly appLogin: string;
  /** A file that exists on `main`. */
  readonly mainFile: { readonly path: string; readonly content: string };
  /** Builds one commit that writes `files` on top of `parent` ("main" or a commit SHA), as a Runner's bundle. */
  commit(req: { parent: string; files: Record<string, string>; message: string }): Promise<Bundle>;
  /** How long GitHub may take to show a write in listActivity. */
  readonly activityDelayMs: number;
  /** Takes a label off the Ticket where the port can't, so a rerun's label write is new activity again. */
  unlabelTicket(label: string): Promise<void>;
  /** Removes what the suite created (branches, PR) where the port can't. */
  cleanup(state: { branches: readonly string[]; pr?: number }): Promise<void>;
}

export function describeGitHubContract(name: string, makeFixture: () => Promise<GitHubContractFixture>): void {
  describe(`GitHub contract: ${name}`, () => {
    let f: GitHubContractFixture;
    const branch = `contract/${randomUUID().slice(0, 8)}`;
    const ffBranch = `${branch}-ff`;
    const siblingBranch = `${branch}-sibling`;
    const otherBranch = `${branch}-other`;
    const state: { branches: string[]; pr?: number } = { branches: [branch, ffBranch, siblingBranch, otherBranch] };

    beforeAll(async () => {
      f = await makeFixture();
    }, 60_000);

    afterAll(async () => {
      await f?.cleanup(state);
    }, 60_000);

    it("tells collaborators with write access from everyone else", async () => {
      expect(await f.github.hasWriteAccess({ repo: f.repo, user: f.collaborator })).toBe(true);
      expect(await f.github.hasWriteAccess({ repo: f.repo, user: f.outsider })).toBe(false);
    });

    it("reads a Ticket's title and body, and nothing for a Ticket that doesn't exist", async () => {
      const ticket = await f.github.readTicket({ repo: f.repo, ticket: f.ticket });
      expect(ticket).toEqual({ title: expect.any(String), body: expect.any(String) });
      expect(ticket!.title.length).toBeGreaterThan(0);
      expect(await f.github.readTicket({ repo: f.repo, ticket: 999_999_999 })).toBeUndefined();
    });

    it("reads a file from a ref, and nothing for a path that isn't there", async () => {
      expect(await f.github.readFile({ repo: f.repo, ref: "main", path: f.mainFile.path })).toBe(f.mainFile.content);
      expect(await f.github.readFile({ repo: f.repo, ref: "main", path: `no-such-file-${randomUUID()}` })).toBeUndefined();
    });

    describe("pushing bundles (fast-forward only)", () => {
      const path = `.factory/contract/${branch.split("/")[1]}.md`;
      let first: Bundle;
      let second: Bundle;
      let sibling: Bundle;

      it("creates a branch from a bundle built on main", async () => {
        first = await f.commit({ parent: "main", files: { [path]: "first\n" }, message: "contract: first" });
        expect(await f.github.pushBundle({ repo: f.repo, branch, bundle: first, fastForwardOnly: true })).toEqual({ accepted: true });

        expect(await f.github.readFile({ repo: f.repo, ref: branch, path })).toBe("first\n");
        expect(await f.github.readFile({ repo: f.repo, ref: first.headSha, path })).toBe("first\n");
        expect(await f.github.changedFiles({ repo: f.repo, base: "main", head: branch })).toEqual({
          files: [{ path, status: "added", addedLines: ["first"] }],
          complete: true,
        });
      });

      it("fast-forwards the branch to a bundle built on its tip", async () => {
        second = await f.commit({ parent: first.headSha, files: { [path]: "second\n" }, message: "contract: second" });
        expect(await f.github.pushBundle({ repo: f.repo, branch, bundle: second, fastForwardOnly: true })).toEqual({ accepted: true });
        expect(await f.github.readFile({ repo: f.repo, ref: branch, path })).toBe("second\n");
      });

      it("accepts the branch's current tip again (a repeated push)", async () => {
        expect(await f.github.pushBundle({ repo: f.repo, branch, bundle: second, fastForwardOnly: true })).toEqual({ accepted: true });
      });

      it("rejects a bundle that isn't built on the branch's tip, leaving the branch alone", async () => {
        sibling = await f.commit({ parent: "main", files: { [path]: "sibling\n" }, message: "contract: sibling" });
        expect(await f.github.pushBundle({ repo: f.repo, branch, bundle: sibling, fastForwardOnly: true })).toEqual({
          accepted: false,
          reason: "non-fast-forward",
        });
        expect(await f.github.readFile({ repo: f.repo, ref: branch, path })).toBe("second\n");
      });

      it("compares a commit with a branch's tip", async () => {
        expect(await f.github.pushBundle({ repo: f.repo, branch: siblingBranch, bundle: sibling, fastForwardOnly: true })).toEqual({ accepted: true });
        const compare = (base: string, head: string) => f.github.compareCommits({ repo: f.repo, base, head });

        expect(await compare(first.headSha, second.headSha)).toEqual({ status: "ahead", baseSha: first.headSha });
        expect(await compare(branch, second.headSha)).toEqual({ status: "identical", baseSha: second.headSha });
        expect(await compare(branch, first.headSha)).toEqual({ status: "behind", baseSha: second.headSha });
        expect(await compare(branch, sibling.headSha)).toEqual({ status: "diverged", baseSha: second.headSha });
      });

      it("fast-forwards a branch to a commit already in the repo, and refuses anything that isn't a fast-forward", async () => {
        expect(await f.github.pushBundle({ repo: f.repo, branch: ffBranch, bundle: first, fastForwardOnly: true })).toEqual({ accepted: true });

        expect(await f.github.fastForwardBranch({ repo: f.repo, branch: ffBranch, sha: second.headSha })).toEqual({ accepted: true });
        expect(await f.github.readFile({ repo: f.repo, ref: ffBranch, path })).toBe("second\n");
        expect(await f.github.fastForwardBranch({ repo: f.repo, branch: ffBranch, sha: second.headSha })).toEqual({ accepted: true }); // repeated

        const rejected = { accepted: false, reason: "non-fast-forward" };
        expect(await f.github.fastForwardBranch({ repo: f.repo, branch: ffBranch, sha: first.headSha })).toEqual(rejected); // backwards
        expect(await f.github.fastForwardBranch({ repo: f.repo, branch: ffBranch, sha: sibling.headSha })).toEqual(rejected); // sideways
        expect(await f.github.readFile({ repo: f.repo, ref: ffBranch, path })).toBe("second\n");
      });

      it("merges one branch into another with a merge commit on top, and tells up-to-date and conflicting merges apart (ADR-0008)", async () => {
        // ffBranch is at `second`; otherBranch changes a different file on main, siblingBranch the same file differently.
        const other = await f.commit({ parent: "main", files: { [`${path}.other`]: "other\n" }, message: "contract: other" });
        expect(await f.github.pushBundle({ repo: f.repo, branch: otherBranch, bundle: other, fastForwardOnly: true })).toEqual({ accepted: true });

        const merged = await f.github.mergeBaseIntoBranch({ repo: f.repo, branch: ffBranch, base: otherBranch });
        expect(merged).toMatchObject({ status: "merged", parents: [second.headSha, other.headSha] });
        expect(await f.github.compareCommits({ repo: f.repo, base: ffBranch, head: second.headSha })).toMatchObject({ status: "behind" }); // history kept
        expect(await f.github.readFile({ repo: f.repo, ref: ffBranch, path })).toBe("second\n");
        expect(await f.github.readFile({ repo: f.repo, ref: ffBranch, path: `${path}.other` })).toBe("other\n");

        expect(await f.github.mergeBaseIntoBranch({ repo: f.repo, branch: ffBranch, base: otherBranch })).toEqual({ status: "up-to-date" });
        expect(await f.github.mergeBaseIntoBranch({ repo: f.repo, branch: ffBranch, base: siblingBranch })).toEqual({ status: "conflict" });
        expect(await f.github.readFile({ repo: f.repo, ref: ffBranch, path })).toBe("second\n"); // a conflict writes nothing
      });

      it("opens one draft PR for the branch and finds it again", async () => {
        expect(await f.github.findPullRequest({ repo: f.repo, head: branch })).toBeUndefined();

        const pr = await f.github.openPullRequest({ repo: f.repo, head: branch, base: "main", title: "Contract test", body: "Opened by the GitHub contract suite.", draft: true });
        state.pr = pr.number;
        expect(pr.url).toContain(`/${f.repo}/pull/${pr.number}`);
        expect(await f.github.findPullRequest({ repo: f.repo, head: branch })).toEqual(pr);
      });

      it("labels, reviews and posts a check run on the PR as the factory", async () => {
        const number = state.pr!;
        await f.github.labelPullRequest({ repo: f.repo, number, label: "factory:contract-test" });
        await f.github.labelPullRequest({ repo: f.repo, number, label: "factory:contract-test" }); // idempotent
        // The factory's App authored the PR, so both verdicts must still be postable.
        await f.github.postPullRequestReview({ repo: f.repo, number, headSha: second.headSha, verdict: "pass", body: "contract: pass" });
        await f.github.postPullRequestReview({ repo: f.repo, number, headSha: second.headSha, verdict: "changes-requested", body: "contract: changes" });
        await f.github.postCheckRun({ repo: f.repo, headSha: second.headSha, name: "factory/contract", conclusion: "success", summary: "contract" });
      });

      it("lists a commit's check runs by name, each with the slug of the App that posted it (ADR-0019)", async () => {
        const runs = await f.github.listCheckRuns({ repo: f.repo, sha: second.headSha, name: "factory/contract" });
        expect(runs).toEqual([expect.objectContaining({ name: "factory/contract", app: f.appLogin.replace(/\[bot\]$/, ""), status: "completed", conclusion: "success" })]);
        expect(await f.github.listCheckRuns({ repo: f.repo, sha: second.headSha, name: "factory/no-such-check" })).toEqual([]);
      });

      it("takes the draft PR out of draft, harmlessly when repeated", async () => {
        await f.github.markPullRequestReady({ repo: f.repo, number: state.pr! });
        await f.github.markPullRequestReady({ repo: f.repo, number: state.pr! });
      });
    });

    it("shows the factory's own comment and label on a Ticket as activity by the App", async () => {
      // GitHub records no event for re-adding a label the Ticket already has, so start from a Ticket without it.
      await f.unlabelTicket("factory:contract-test");
      const since = new Date(Date.now() - 60_000);
      const marker = randomUUID();
      await f.github.commentOnTicket({ repo: f.repo, ticket: f.ticket, body: `Contract test comment ${marker}` });
      await f.github.labelTicket({ repo: f.repo, ticket: f.ticket, label: "factory:contract-test" });

      const deadline = Date.now() + f.activityDelayMs;
      let events: readonly GitHubEvent[] = [];
      let listing: ActivityListing = { events };
      const seen = () =>
        events.some((e) => e.kind === "commented" && e.ticket === f.ticket && e.actor === f.appLogin) &&
        events.some((e) => e.kind === "labeled" && e.ticket === f.ticket && e.label === "factory:contract-test" && e.actor === f.appLogin);
      do {
        listing = await f.github.listActivity(since);
        events = listing.events;
        if (seen()) break;
        await new Promise((r) => setTimeout(r, 5_000));
      } while (Date.now() < deadline);

      expect(seen()).toBe(true);
      for (const e of events) expect(e.at.getTime()).toBeGreaterThanOrEqual(since.getTime());
      expect(new Set(events.map((e) => e.id)).size).toBe(events.length); // one event per ID within a poll
      expect(listing.cutAt).toBeUndefined(); // a minute of activity is never cut (#44)
    }, 180_000);
  });
}
