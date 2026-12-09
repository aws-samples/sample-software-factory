// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { createHash, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DirectoryArtifactStore, runKey } from "../../src/adapters/artifacts.js";
import { bundlePrerequisites, commitFiles, createBundle, git } from "../../src/adapters/git.js";
import { GitHubAppAdapter, isGitAuthFailure, isGitNetworkFailure, nextPageQuery, SEED_MAIN_REF, SEED_REF, STEP_PERMISSIONS } from "../../src/adapters/github-app/github-app-adapter.js";
import type { GitHubCall } from "../../src/adapters/github-app/github-calls.js";
import { GitHubRateLimitedError, GitHubTransientError, InstallationTokens, TRANSIENT_ERROR } from "../../src/adapters/github-app/installation-tokens.js";
import { ListingCache } from "../../src/adapters/github-app/listing-cache.js";
import { SeedCache } from "../../src/adapters/github-app/seed-cache.js";
import type { Bundle, GitHubPort } from "../../src/core/ports.js";

const REPO = "factory-org/target";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const APP_ID = "6030080";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly auth: string;
  readonly body?: unknown;
  readonly ifNoneMatch?: string;
}

/** A stand-in for api.github.com: records every request and answers from `routes`. */
function fakeApi(routes: Record<string, unknown> = {}) {
  const seen: Seen[] = [];
  const minted: { token: string; body: { repositories: string[]; permissions: Record<string, string> } }[] = [];
  let n = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = init?.headers as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname + url.search;
    seen.push({ method, path, auth: headers.Authorization ?? "", body, ...(headers["If-None-Match"] === undefined ? {} : { ifNoneMatch: headers["If-None-Match"] }) });
    // One installation covers every repo, as one deployment's Target repos share one (#40).
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname)) return Response.json({ id: 77 });
    if (url.pathname === "/app/installations/77/access_tokens") {
      const token = `ghs_test_${++n}`;
      minted.push({ token, body });
      return Response.json({ token });
    }
    const key = `${method} ${url.pathname}`;
    if (key in routes) {
      const value = routes[key];
      if (typeof value === "function") return (value as (url: URL, headers: Record<string, string>) => Response)(url, headers);
      if (value instanceof Response) return value;
      return typeof value === "string" ? new Response(value) : Response.json(value ?? {});
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetchFn, seen, minted };
}

function adapter(api: ReturnType<typeof fakeApi>, extra: Partial<ConstructorParameters<typeof GitHubAppAdapter>[0]> = {}) {
  const tokens = new InstallationTokens({ appId: APP_ID, privateKey: async () => privateKey, fetch: api.fetchFn });
  return new GitHubAppAdapter({ tokens, repos: [REPO], bundles: new DirectoryArtifactStore(tmpdir()), fetch: api.fetchFn, ...extra });
}

describe("GitHub App adapter: installation tokens", () => {
  it("signs an App JWT that GitHub can verify, issued by the App", async () => {
    const api = fakeApi({ [`POST /repos/${REPO}/issues/5/comments`]: {} });
    await adapter(api).commentOnTicket({ repo: REPO, ticket: 5, body: "hi" });

    const jwt = api.seen.find((s) => s.path.endsWith("/installation"))!.auth.replace("Bearer ", "");
    const [h, p, sig] = jwt.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString()) as { iss: string; iat: number; exp: number };
    expect(payload.iss).toBe(APP_ID);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
  });

  const calls: Record<Exclude<keyof GitHubPort, "pushBundle"> | "mainTip", [string, unknown, (g: GitHubAppAdapter) => Promise<unknown>]> = {
    mainTip: ["GET /repos/factory-org/target/git/ref/heads/main", { object: { sha: SHA_A } }, (g) => g.mainTip(REPO)],
    listActivity: ["GET /repos/factory-org/target/issues", [], (g) => g.listActivity(new Date())],
    hasWriteAccess: ["GET /repos/factory-org/target/collaborators/alice/permission", { permission: "write" }, (g) => g.hasWriteAccess({ repo: REPO, user: "alice" })],
    findPullRequest: ["GET /repos/factory-org/target/pulls", [], (g) => g.findPullRequest({ repo: REPO, head: "agent/5" })],
    openPullRequest: ["POST /repos/factory-org/target/pulls", { number: 9, html_url: "u" }, (g) => g.openPullRequest({ repo: REPO, head: "agent/5", base: "main", title: "t", body: "b", draft: true })],
    commentOnTicket: ["POST /repos/factory-org/target/issues/5/comments", {}, (g) => g.commentOnTicket({ repo: REPO, ticket: 5, body: "b" })],
    readTicket: ["GET /repos/factory-org/target/issues/5", { title: "t", body: "b" }, (g) => g.readTicket({ repo: REPO, ticket: 5 })],
    labelTicket: ["POST /repos/factory-org/target/issues/5/labels", [], (g) => g.labelTicket({ repo: REPO, ticket: 5, label: "l" })],
    readFile: ["GET /repos/factory-org/target/contents/.factory/check.sh", "npm test", (g) => g.readFile({ repo: REPO, ref: "main", path: ".factory/check.sh" })],
    changedFiles: ["GET /repos/factory-org/target/compare/main...abc", { files: [] }, (g) => g.changedFiles({ repo: REPO, base: "main", head: "abc" })],
    postCheckRun: ["POST /repos/factory-org/target/check-runs", {}, (g) => g.postCheckRun({ repo: REPO, headSha: "abc", name: "factory/verify", conclusion: "success", summary: "ok" })],
    labelPullRequest: ["POST /repos/factory-org/target/issues/9/labels", [], (g) => g.labelPullRequest({ repo: REPO, number: 9, label: "l" })],
    postPullRequestReview: ["POST /repos/factory-org/target/pulls/9/reviews", {}, (g) => g.postPullRequestReview({ repo: REPO, number: 9, headSha: "abc", verdict: "pass", body: "b" })],
    compareCommits: ["GET /repos/factory-org/target/compare/main...abc", { status: "ahead", base_commit: { sha: SHA_A } }, (g) => g.compareCommits({ repo: REPO, base: "main", head: "abc" })],
    fastForwardBranch: ["PATCH /repos/factory-org/target/git/refs/heads/main", { object: { sha: SHA_B } }, (g) => g.fastForwardBranch({ repo: REPO, branch: "main", sha: SHA_B })],
    markPullRequestReady: ["POST /graphql", { data: {} }, (g) => g.markPullRequestReady({ repo: REPO, number: 9 })],
    mergeBaseIntoBranch: ["POST /repos/factory-org/target/merges", () => new Response(null, { status: 204 }), (g) => g.mergeBaseIntoBranch({ repo: REPO, branch: "agent/5", base: "main" })],
    listCheckRuns: [`GET /repos/factory-org/target/commits/${SHA_A}/check-runs`, { check_runs: [] }, (g) => g.listCheckRuns({ repo: REPO, sha: SHA_A, name: "ci" })],
  };

  for (const [step, [route, response, call]] of Object.entries(calls)) {
    it(`${step} mints a token scoped to the Target repo and the step's permissions only, and reuses it (#26)`, async () => {
      const api = fakeApi({
        [route]: response,
        "GET /repos/factory-org/target/issues/events": [],
        "GET /repos/factory-org/target/issues/comments": [],
        "GET /repos/factory-org/target/pulls/9": { number: 9, node_id: "PR_9", draft: true },
      });
      const github = adapter(api);
      await call(github);
      await call(github);

      expect(api.minted).toHaveLength(1); // reused by the next step with the same permissions (#26)
      for (const m of api.minted) expect(m.body).toEqual({ repositories: ["target"], permissions: STEP_PERMISSIONS[step as keyof typeof STEP_PERMISSIONS] });
      const used = api.seen.filter((s) => (s.path.startsWith(`/repos/${REPO}/`) && !s.path.endsWith("/installation")) || s.path === "/graphql");
      expect(used.length).toBeGreaterThan(0);
      for (const s of used) expect(api.minted.map((m) => `Bearer ${m.token}`)).toContain(s.auth);
    });
  }

  it("asks for no write permission on steps that only read", () => {
    for (const step of ["listActivity", "hasWriteAccess", "findPullRequest", "readFile", "changedFiles", "compareCommits", "listCheckRuns", "fetchSeed", "mainTip"] as const) {
      expect(Object.values(STEP_PERMISSIONS[step])).not.toContain("write");
    }
  });

  it("refuses repos that aren't Target repos, without minting a token", async () => {
    const api = fakeApi();
    await expect(adapter(api).commentOnTicket({ repo: "someone/else", ticket: 1, body: "x" })).rejects.toThrow(/not a Target repo/);
    expect(api.minted).toEqual([]);
  });

  it("keeps the token out of errors", async () => {
    const api = fakeApi({ "POST /repos/factory-org/target/issues/5/comments": Response.json({ message: "Validation Failed" }, { status: 422 }) });
    const err = (await adapter(api).commentOnTicket({ repo: REPO, ticket: 5, body: "x" }).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/422.*Validation Failed/);
    expect(err.message).not.toContain(api.minted[0]!.token);
  });

  it("posts review verdicts as COMMENT reviews, since GitHub refuses approvals from the PR's author (the App)", async () => {
    const api = fakeApi({ "POST /repos/factory-org/target/pulls/9/reviews": {} });
    await adapter(api).postPullRequestReview({ repo: REPO, number: 9, headSha: "abc", verdict: "changes-requested", body: "- fix it" });
    const review = api.seen.find((s) => s.path.endsWith("/reviews"))!;
    expect(review.body).toMatchObject({ commit_id: "abc", event: "COMMENT" });
    expect((review.body as { body: string }).body).toContain("changes requested");
  });

  it("reports write access only for admin and write collaborators", async () => {
    for (const [permission, expected] of [["admin", true], ["write", true], ["read", false], ["none", false]] as const) {
      const api = fakeApi({ "GET /repos/factory-org/target/collaborators/u/permission": { permission } });
      expect(await adapter(api).hasWriteAccess({ repo: REPO, user: "u" })).toBe(expected);
    }
    expect(await adapter(fakeApi()).hasWriteAccess({ repo: REPO, user: "ghost" })).toBe(false); // 404: no such user
  });
});

describe("GitHub App adapter: merging by fast-forward", () => {
  const REF = "PATCH /repos/factory-org/target/git/refs/heads/main";

  it("moves the branch with one ref update that GitHub applies only as a fast-forward, never forced", async () => {
    const api = fakeApi({ [REF]: { object: { sha: SHA_B } } });

    expect(await adapter(api).fastForwardBranch({ repo: REPO, branch: "main", sha: SHA_B })).toEqual({ accepted: true });

    const update = api.seen.find((s) => s.method === "PATCH")!;
    expect(update.body).toEqual({ sha: SHA_B, force: false });
    expect(api.minted.map((m) => m.body.permissions)).toEqual([{ contents: "write" }]); // the factory's own token
  });

  it("reports a branch that moved meanwhile as non-fast-forward, and other refusals with their reason", async () => {
    const moved = fakeApi({ [REF]: Response.json({ message: "Update is not a fast forward" }, { status: 422 }) });
    expect(await adapter(moved).fastForwardBranch({ repo: REPO, branch: "main", sha: SHA_B })).toEqual({ accepted: false, reason: "non-fast-forward" });

    const protectedBranch = fakeApi({ [REF]: Response.json({ message: "Protected branch update failed" }, { status: 422 }) });
    expect(await adapter(protectedBranch).fastForwardBranch({ repo: REPO, branch: "main", sha: SHA_B })).toEqual({
      accepted: false,
      reason: "422: Protected branch update failed",
    });
  });

  it("merges main into a PR branch with GitHub's merge API, telling a new commit, an up-to-date branch and a conflict apart", async () => {
    const MERGES = "POST /repos/factory-org/target/merges";
    const api = fakeApi({ [MERGES]: Response.json({ sha: SHA_B, parents: [{ sha: SHA_A }, { sha: SHA_C }] }, { status: 201 }) });
    expect(await adapter(api).mergeBaseIntoBranch({ repo: REPO, branch: "agent/5", base: "main" })).toEqual({ status: "merged", sha: SHA_B, parents: [SHA_A, SHA_C] });
    const merge = api.seen.find((s) => s.method === "POST" && s.path.endsWith("/merges"))!;
    expect(merge.body).toMatchObject({ base: "agent/5", head: "main" }); // GitHub's `base` is the branch that receives the merge
    expect(api.minted.map((m) => m.body.permissions)).toEqual([{ contents: "write" }]);

    const upToDate = fakeApi({ [MERGES]: () => new Response(null, { status: 204 }) });
    expect(await adapter(upToDate).mergeBaseIntoBranch({ repo: REPO, branch: "agent/5", base: "main" })).toEqual({ status: "up-to-date" });
    const conflict = fakeApi({ [MERGES]: Response.json({ message: "Merge conflict" }, { status: 409 }) });
    expect(await adapter(conflict).mergeBaseIntoBranch({ repo: REPO, branch: "agent/5", base: "main" })).toEqual({ status: "conflict" });
    const missing = fakeApi({ [MERGES]: Response.json({ message: "Base does not exist" }, { status: 404 }) });
    await expect(adapter(missing).mergeBaseIntoBranch({ repo: REPO, branch: "agent/5", base: "main" })).rejects.toThrow(/404/);
    await expect(adapter(fakeApi()).mergeBaseIntoBranch({ repo: REPO, branch: "../x", base: "main" })).rejects.toThrow(/invalid branch/);
  });

  it("refuses a malformed branch or commit without minting a token", async () => {
    const api = fakeApi();
    await expect(adapter(api).fastForwardBranch({ repo: REPO, branch: "../main", sha: SHA_B })).rejects.toThrow(/invalid branch/);
    await expect(adapter(api).fastForwardBranch({ repo: REPO, branch: "main", sha: "HEAD" })).rejects.toThrow(/invalid commit/);
    expect(api.minted).toEqual([]);
  });

  it("compares a commit with a branch's tip using GitHub's compare status", async () => {
    const api = fakeApi({ "GET /repos/factory-org/target/compare/main...abc": { status: "diverged", base_commit: { sha: SHA_A } } });
    expect(await adapter(api).compareCommits({ repo: REPO, base: "main", head: "abc" })).toEqual({ status: "diverged", baseSha: SHA_A });

    const odd = fakeApi({ "GET /repos/factory-org/target/compare/main...abc": { status: "weird", base_commit: { sha: SHA_A } } });
    await expect(adapter(odd).compareCommits({ repo: REPO, base: "main", head: "abc" })).rejects.toThrow(/unexpected compare/);
  });

  it("lists changed files with their status and added lines, and a 300-file list as incomplete", async () => {
    const api = fakeApi({
      "GET /repos/factory-org/target/compare/main...abc": {
        files: [
          { filename: "test/b.test.ts", status: "modified", patch: '@@ -1,2 +1,2 @@\n import { it } from "vitest";\n-it("b", () => {});\n+it.skip("b", () => {});' },
          { filename: "test/a.test.ts", status: "removed", patch: '@@ -1 +0,0 @@\n-it("a", () => {});' },
          { filename: "src/moved.ts", status: "renamed", previous_filename: "test/moved.test.ts" },
          { filename: "logo.png", status: "added" },
        ],
      },
    });
    expect(await adapter(api).changedFiles({ repo: REPO, base: "main", head: "abc" })).toEqual({
      files: [
        { path: "logo.png", status: "added" },
        { path: "src/moved.ts", status: "renamed", previousPath: "test/moved.test.ts" },
        { path: "test/a.test.ts", status: "removed", addedLines: [] },
        { path: "test/b.test.ts", status: "modified", addedLines: ['it.skip("b", () => {});'] },
      ],
      complete: true,
    });

    const many = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: "added", patch: "@@ -0,0 +1 @@\n+x" }));
    const big = fakeApi({ "GET /repos/factory-org/target/compare/main...abc": { files: many } });
    expect((await adapter(big).changedFiles({ repo: REPO, base: "main", head: "abc" })).complete).toBe(false);
  });

  it("takes a draft PR out of draft through GraphQL, and leaves a ready PR alone", async () => {
    const draft = fakeApi({ "GET /repos/factory-org/target/pulls/9": { node_id: "PR_9", draft: true }, "POST /graphql": { data: {} } });
    await adapter(draft).markPullRequestReady({ repo: REPO, number: 9 });
    const mutation = draft.seen.find((s) => s.path === "/graphql")!;
    expect(mutation.body).toMatchObject({ variables: { id: "PR_9" } });
    expect((mutation.body as { query: string }).query).toContain("markPullRequestReadyForReview");

    const ready = fakeApi({ "GET /repos/factory-org/target/pulls/9": { node_id: "PR_9", draft: false } });
    await adapter(ready).markPullRequestReady({ repo: REPO, number: 9 });
    expect(ready.seen.some((s) => s.path === "/graphql")).toBe(false);
  });

  it("fails when GraphQL reports an error in a 200 response", async () => {
    const api = fakeApi({ "GET /repos/factory-org/target/pulls/9": { node_id: "PR_9", draft: true }, "POST /graphql": { errors: [{ message: "Resource not accessible" }] } });
    await expect(adapter(api).markPullRequestReady({ repo: REPO, number: 9 })).rejects.toThrow(/Resource not accessible/);
  });
});

describe("GitHub App adapter: listActivity", () => {
  const since = new Date("2026-12-01T12:00:00Z");
  const before = "2026-12-01T11:00:00Z";
  const during = "2026-12-01T12:01:00Z";

  it("maps Tickets filed, labels and comments in the window to GitHub events", async () => {
    const api = fakeApi({
      "GET /repos/factory-org/target/issues": [
        { id: 1, number: 5, user: { login: "alice" }, created_at: during, labels: [{ name: "agent:implement" }, "bug"] },
        { id: 2, number: 6, user: { login: "alice" }, created_at: during, pull_request: {} }, // a PR, not a Ticket
        { id: 3, number: 4, user: { login: "alice" }, created_at: before }, // only updated in the window
      ],
      "GET /repos/factory-org/target/issues/events": [
        { id: 10, event: "labeled", actor: { login: "alice" }, created_at: during, label: { name: "agent:implement" }, issue: { number: 5 } },
        { id: 11, event: "assigned", actor: { login: "alice" }, created_at: during, issue: { number: 5 } },
        { id: 12, event: "labeled", actor: { login: "alice" }, created_at: before, label: { name: "agent:implement" }, issue: { number: 4 } },
      ],
      "GET /repos/factory-org/target/issues/comments": [
        { id: 20, user: { login: "bob" }, created_at: during, issue_url: "https://api.github.com/repos/factory-org/target/issues/5", html_url: "https://github.com/factory-org/target/issues/5#c" },
        { id: 21, user: { login: "bob" }, created_at: during, issue_url: "https://api.github.com/repos/factory-org/target/issues/7", html_url: "https://github.com/factory-org/target/pull/7#c", body: "Handle the empty case." },
        { id: 22, user: { login: "bob" }, created_at: during, issue_url: "https://api.github.com/repos/factory-org/target/issues/8", html_url: "https://github.com/factory-org/target/pull/8#c" },
      ],
      "GET /repos/factory-org/target/pulls/7": { number: 7, html_url: "u", head: { ref: "agent/5", repo: { full_name: REPO } } },
      "GET /repos/factory-org/target/pulls/8": { number: 8, html_url: "u", head: { ref: "agent/5", repo: { full_name: "stranger/fork" } } },
    });

    expect((await adapter(api).listActivity(since)).events).toEqual([
      { kind: "opened", id: "issue:1", repo: REPO, ticket: 5, author: "alice", at: new Date(during), labels: ["agent:implement", "bug"] },
      { kind: "labeled", id: "issue-event:10", repo: REPO, ticket: 5, label: "agent:implement", actor: "alice", at: new Date(during) },
      { kind: "commented", id: "comment:20", repo: REPO, ticket: 5, actor: "bob", at: new Date(during) },
      { kind: "pr-commented", id: "comment:21", repo: REPO, pr: 7, head: "agent/5", actor: "bob", body: "Handle the empty case.", at: new Date(during) },
      // the fork's PR #8 is dropped: only branches in the Target repo can be factory branches
    ]);
  });

  it("lists every Target repo, each with a token minted for that repo alone, and tags each request with its repo (#40)", async () => {
    const OTHER = "factory-org/second";
    const opened = (id: number, number: number) => ({ id, number, user: { login: "alice" }, created_at: during, labels: [] });
    const api = fakeApi({
      "GET /repos/factory-org/target/issues": [opened(1, 5)],
      "GET /repos/factory-org/second/issues": [opened(2, 5)], // the same number in another repo: another Ticket
      "GET /repos/factory-org/target/issues/events": [],
      "GET /repos/factory-org/second/issues/events": [],
      "GET /repos/factory-org/target/issues/comments": [],
      "GET /repos/factory-org/second/issues/comments": [],
    });
    const calls: GitHubCall[] = [];
    const { events } = await adapter(api, { repos: [REPO, OTHER], onCall: (c) => calls.push(c) }).listActivity(since);

    expect(events.map((e) => [e.repo, e.kind, "ticket" in e ? e.ticket : undefined])).toEqual([
      [REPO, "opened", 5],
      [OTHER, "opened", 5],
    ]);
    expect(api.minted.map((m) => m.body.repositories)).toEqual([["target"], ["second"]]);
    const listings = calls.filter((c) => c.step === "listActivity");
    expect(new Set(listings.map((c) => c.repo))).toEqual(new Set([REPO, OTHER]));
    expect(calls.filter((c) => c.step === "mintToken").map((c) => c.repo)).toEqual([REPO, OTHER]);
    // A repo outside the list is still refused.
    await expect(adapter(api, { repos: [REPO, OTHER] }).readTicket({ repo: "factory-org/third", ticket: 1 })).rejects.toThrow(/not a Target repo/);
  });

  it("follows GitHub's next-page links, which name the repo by ID, on the repo's own URL (#19)", async () => {
    const ticket = (n: number) => ({ id: n, number: n, user: { login: "alice" }, created_at: during, labels: [] });
    const api = fakeApi({
      "GET /repos/factory-org/target/issues": (url: URL) =>
        url.searchParams.get("after") === "c2"
          ? Response.json([ticket(2)])
          : Response.json([ticket(1)], { headers: { link: '<https://api.github.com/repositories/1481142754/issues?state=all&per_page=100&after=c2&page=2>; rel="next"' } }),
      "GET /repos/factory-org/target/issues/events": [],
      "GET /repos/factory-org/target/issues/comments": [],
    });
    expect((await adapter(api).listActivity(since)).events.map((e) => e.kind === "opened" && e.ticket)).toEqual([1, 2]);
    expect(api.seen.filter((s) => s.path.includes("/issues?")).map((s) => s.path)).toEqual([
      expect.stringMatching(/^\/repos\/factory-org\/target\/issues\?state=all/),
      "/repos/factory-org/target/issues?state=all&per_page=100&after=c2&page=2",
    ]);
  });

  it("fails rather than cut a listing whose window it can't find the start of, so the poll cursor holds (ADR-0007)", async () => {
    // Every page of issue events is in the window and has a next page, whatever page is asked for.
    const labeled = { id: 1, event: "labeled", actor: { login: "alice" }, created_at: during, label: { name: "agent:implement" }, issue: { number: 5 } };
    const api = fakeApi({
      "GET /repos/factory-org/target/issues": [],
      "GET /repos/factory-org/target/issues/events": (url: URL) =>
        Response.json([labeled], { headers: { link: `<https://api.github.com/repositories/1/issues/events?per_page=100&page=${Number(url.searchParams.get("page") ?? "1") + 1}>; rel="next"` } }),
    });
    await expect(adapter(api).listActivity(since)).rejects.toThrow(/\/issues\/events for factory-org\/target has more than 10240 pages in the window/);
  });

    it("refuses a next-page link to another host or endpoint", () => {
    expect(() => nextPageQuery("https://evil.example/repositories/1/issues?page=2", "https://api.github.com", "/issues", REPO)).toThrow(/unexpected pagination link/);
    expect(() => nextPageQuery("https://api.github.com/repositories/1/pulls?page=2", "https://api.github.com", "/issues", REPO)).toThrow(/unexpected pagination link/);
  });
});

describe("GitHub App adapter: conditional listings, so an idle repo costs no rate limit (#35)", () => {
  const since = new Date("2026-12-01T12:00:00Z");
  const later = new Date("2026-12-01T13:00:00Z");
  const before = "2026-12-01T11:00:00Z";
  const during = "2026-12-01T12:01:00Z";
  const ticket = (n: number, at = during) => ({ id: n, number: n, user: { login: "alice" }, created_at: at, labels: [] });
  const labeled = (n: number, at = during) => ({ id: 100 + n, event: "labeled", actor: { login: "alice" }, created_at: at, label: { name: "agent:implement" }, issue: { number: n } });
  const comment = (n: number, at = during) => ({ id: 200 + n, user: { login: "bob" }, created_at: at, issue_url: `https://api.github.com/repos/${REPO}/issues/${n}`, html_url: `https://github.com/${REPO}/issues/${n}#c` });
  const LISTINGS = ["/issues", "/issues/events", "/issues/comments"].map((p) => `/repos/${REPO}${p}`);

  /**
   * A listing GitHub serves newest first, `size` items a page, with a weak ETag per page's content. It answers 304
   * to a matching If-None-Match, and its next-page links name the repo by ID, as GitHub's do.
   */
  function listing(items: () => readonly unknown[], size = 100) {
    return (url: URL, headers: Record<string, string>) => {
      // `direction=asc` reverses it, and `since` keeps items updated at or after it, as GitHub's Tickets and comments do.
      type Item = { created_at: string; updated_at?: string };
      const from = url.searchParams.get("since");
      const sorted = url.searchParams.get("direction") === "asc" ? [...items()].reverse() : items();
      const all = from === null ? sorted : sorted.filter((i) => Date.parse((i as Item).updated_at ?? (i as Item).created_at) >= Date.parse(from));
      const page = Number(url.searchParams.get("page") ?? "1");
      const content = all.slice((page - 1) * size, page * size);
      const etag = `W/"${createHash("sha1").update(JSON.stringify(content)).digest("hex")}"`;
      if (headers["If-None-Match"] === etag) {
        return new Response(null, { status: 304, headers: { etag, "x-ratelimit-used": "10", "x-ratelimit-remaining": "4990", "x-ratelimit-resource": "core" } });
      }
      const next = new URL(`https://api.github.com/repositories/1${url.pathname.slice(`/repos/${REPO}`.length)}${url.search}`);
      next.searchParams.set("page", String(page + 1));
      const link: Record<string, string> = page * size < all.length ? { link: `<${next.href}>; rel="next"` } : {};
      return Response.json(content, { headers: { etag, "x-ratelimit-used": "11", "x-ratelimit-remaining": "4989", "x-ratelimit-resource": "core", ...link } });
    };
  }

  function repoApi(state: { issues: readonly unknown[]; events: readonly unknown[]; comments: readonly unknown[] }, size = 100) {
    return fakeApi({
      [`GET /repos/${REPO}/issues`]: listing(() => state.issues, size),
      [`GET /repos/${REPO}/issues/events`]: listing(() => state.events, size),
      [`GET /repos/${REPO}/issues/comments`]: listing(() => state.comments, size),
    });
  }
  const listed = (api: ReturnType<typeof fakeApi>) => api.seen.filter((s) => LISTINGS.includes(s.path.split("?")[0]!));

  it("lists from URLs that don't move from poll to poll: no `since`, newest first", async () => {
    const api = repoApi({ issues: [ticket(1)], events: [], comments: [] });
    const github = adapter(api);
    await github.listActivity(since);
    const first = listed(api).map((s) => s.path);
    await github.listActivity(later);
    expect(listed(api).map((s) => s.path)).toEqual([...first, ...first]);
    for (const path of first) expect(path).not.toContain("since=");
    expect(first).toContain(`/repos/${REPO}/issues/comments?sort=created&direction=desc&per_page=100`);
  });

  it("sends each listing URL's last ETag on the next poll, and only that URL's", async () => {
    const api = repoApi({ issues: [ticket(1)], events: [labeled(1)], comments: [comment(1)] });
    const github = adapter(api);
    await github.listActivity(since);
    expect(listed(api).map((s) => s.ifNoneMatch)).toEqual([undefined, undefined, undefined]);
    await github.listActivity(since);
    const second = listed(api).slice(3);
    expect(second.map((s) => s.ifNoneMatch)).toEqual([expect.stringMatching(/^W\//), expect.stringMatching(/^W\//), expect.stringMatching(/^W\//)]);
    expect(new Set(second.map((s) => s.ifNoneMatch)).size).toBe(3); // per URL: each listing's own ETag
  });

  it("takes a 304 as nothing new: no events past the window, and no error", async () => {
    const api = repoApi({ issues: [ticket(1)], events: [labeled(1)], comments: [comment(1)] });
    const calls: GitHubCall[] = [];
    const github = adapter(api, { onCall: (c) => calls.push(c) });
    expect((await github.listActivity(since)).events).toHaveLength(3);
    expect((await github.listActivity(later)).events).toEqual([]);
    expect(calls.filter((c) => c.step === "listActivity").map((c) => c.status)).toEqual([200, 200, 200, 304, 304, 304]);
  });

  it("still yields the window's events on a 304, so a poll that failed or stopped short loses nothing (ADR-0007)", async () => {
    const api = repoApi({ issues: [ticket(1)], events: [labeled(1)], comments: [comment(1)] });
    const github = adapter(api);
    const first = (await github.listActivity(since)).events;
    expect(first).toHaveLength(3);
    expect((await github.listActivity(since)).events).toEqual(first);
  });

  it("yields the new events from a 200 after a 304", async () => {
    const state = { issues: [ticket(1)] as unknown[], events: [] as unknown[], comments: [] as unknown[] };
    const api = repoApi(state);
    const github = adapter(api);
    await github.listActivity(since);
    await github.listActivity(since);
    state.issues = [ticket(2), ...state.issues];
    state.comments = [comment(2)];
    const third = (await github.listActivity(since)).events;
    expect(third.map((e) => e.id)).toEqual(["issue:2", "issue:1", "comment:202"]);
  });

  it("keys ETags on the URL, not the token, so they outlive a token rotation (ADR-0013)", async () => {
    const api = repoApi({ issues: [ticket(1)], events: [], comments: [] });
    const listings = new ListingCache();
    await adapter(api, { listings }).listActivity(since);
    // A new InstallationTokens mints a new token, as an hourly rotation does; the cache is the Lambda instance's.
    const rotated = (await adapter(api, { listings }).listActivity(since)).events;
    const second = listed(api).slice(3);
    expect(new Set(listed(api).map((s) => s.auth)).size).toBe(2);
    for (const s of second) expect(s.ifNoneMatch).toMatch(/^W\//);
    expect(rotated.map((e) => e.id)).toEqual(["issue:1"]);
  });

  it("logs a 304 with its status and GitHub's x-ratelimit-used and x-ratelimit-remaining", async () => {
    const api = repoApi({ issues: [ticket(1)], events: [], comments: [] });
    const calls: GitHubCall[] = [];
    const github = adapter(api, { onCall: (c) => calls.push(c) });
    await github.listActivity(since);
    await github.listActivity(since);
    const polls = calls.filter((c) => c.step === "listActivity");
    expect(polls[0]).toEqual(expect.objectContaining({ path: "/issues", status: 200, rateLimitUsed: 11, rateLimitRemaining: 4989, rateLimitResource: "core" }));
    expect(polls[3]).toEqual(expect.objectContaining({ path: "/issues", status: 304, write: false, rateLimitUsed: 10, rateLimitRemaining: 4990, rateLimitResource: "core" }));
  });

  it("pages only until a page reaches past the window, and loses no event across pages as the listing shifts", async () => {
    // Newest first, 2 a page: [5, 4] [3, 2] [1]. Tickets 2 and 1 were filed before the window.
    const state = { issues: [ticket(5), ticket(4), ticket(3), ticket(2, before), ticket(1, before)] as unknown[], events: [] as unknown[], comments: [] as unknown[] };
    const api = repoApi(state, 2);
    const github = adapter(api);
    const opened = async () => (await github.listActivity(since)).events.map((e) => e.id);
    const issueRequests = () => api.seen.filter((s) => s.path.split("?")[0] === `/repos/${REPO}/issues`);
    const issuePages = () => issueRequests().map((s) => new URL(s.path, "https://x").searchParams.get("page") ?? "1");

    expect(await opened()).toEqual(["issue:5", "issue:4", "issue:3"]);
    expect(issuePages()).toEqual(["1", "2"]); // page 2 reaches past the window: page 3 isn't read

    expect(await opened()).toEqual(["issue:5", "issue:4", "issue:3"]); // both pages 304: the cached pages, and their next link
    expect(issuePages().slice(2)).toEqual(["1", "2"]);
    expect(issueRequests().slice(2).map((s) => s.ifNoneMatch !== undefined)).toEqual([true, true]);

    state.issues = [ticket(6), ...state.issues]; // every page shifts: [6, 5] [4, 3] [2, 1]
    expect(await opened()).toEqual(["issue:6", "issue:5", "issue:4", "issue:3"]);
    expect(issuePages().slice(4)).toEqual(["1", "2", "3"]);
  });

  describe("a window longer than the page limit: the backlog is read oldest part first, and cut (#44)", () => {
    const at = (s: number) => new Date(since.getTime() + s * 1000).toISOString();
    // Newest first, as GitHub lists them by creation: 25 in the window, one a page.
    const tickets = () => Array.from({ length: 25 }, (_, i) => ticket(25 - i, at(25 - i)));
    const labels = () => Array.from({ length: 25 }, (_, i) => labeled(25 - i, at(25 - i)));
    const requests = (api: ReturnType<typeof fakeApi>, listing: string) => api.seen.filter((s) => s.path.split("?")[0] === `/repos/${REPO}${listing}`).map((s) => new URL(s.path, "https://x").searchParams);

    it("reads Tickets oldest first from the window's start, skipping older issues updated in it, cut at the last one read", async () => {
      const stale = { ...ticket(99, before), updated_at: during }; // filed before the window, updated in it
      const api = repoApi({ issues: [...tickets(), stale], events: [], comments: [] }, 1);

      const listing = await adapter(api).listActivity(since);

      expect(listing.cutAt).toEqual(new Date(at(9)));
      expect(listing.events.map((e) => e.id)).toEqual(Array.from({ length: 9 }, (_, i) => `issue:${i + 1}`));
      const oldestFirst = requests(api, "/issues").filter((q) => q.get("direction") === "asc");
      expect(oldestFirst).toHaveLength(10);
      expect(oldestFirst[0]!.get("since")).toBe("2026-12-01T11:59:59Z"); // a second early: GitHub's since is "after"
    });

    it("drains the backlog over several reads, each from the last one's cut, until one is complete", async () => {
      const api = repoApi({ issues: tickets(), events: [], comments: [...Array.from({ length: 25 }, (_, i) => comment(25 - i, at(25 - i)))] }, 1);
      const github = adapter(api);
      const seen = new Set<string>();
      const cuts: (Date | undefined)[] = [];
      let from = since;
      for (let read = 0; read < 10; read++) {
        const { events, cutAt } = await github.listActivity(from);
        for (const e of events) if (!cutAt || e.at < cutAt) seen.add(e.id);
        cuts.push(cutAt);
        if (!cutAt) break;
        from = cutAt;
      }
      expect(cuts).toEqual([new Date(at(10)), new Date(at(18)), undefined]);
      expect(seen.size).toBe(50); // every Ticket and every comment, each read before its listing's cut
    });

    it("reads issue events, which take no sort, by seeking into the newest-first listing, cut at the first page read", async () => {
      const old = [labeled(51, before), labeled(52, before), labeled(53, before)];
      const api = repoApi({ issues: [], events: [...labels(), ...old], comments: [] }, 1);

      const listing = await adapter(api).listActivity(since);

      // Page 26 is the first to reach past the window, so pages 19 to 26 are read: the 7 oldest events in it.
      expect(listing.cutAt).toEqual(new Date(at(7)));
      expect(listing.events.map((e) => e.id)).toEqual([7, 6, 5, 4, 3, 2, 1].map((n) => `issue-event:${100 + n}`));
      const pages = requests(api, "/issues/events").map((q) => q.get("page") ?? "1");
      expect(pages.slice(10)).toEqual(["20", "40", "30", "25", "27", "26", "19", "20", "21", "22", "23", "24", "25", "26"]);
    });

    it("loses no issue event older than the cut while new activity shifts the listing during a seek", async () => {
      const state = { issues: [] as unknown[], events: [...labels(), labeled(51, before)] as unknown[], comments: [] as unknown[] };
      let newer = 0;
      let requested = 0;
      const api = fakeApi({
        [`GET /repos/${REPO}/issues`]: listing(() => state.issues, 1),
        [`GET /repos/${REPO}/issues/comments`]: listing(() => state.comments, 1),
        // Every tenth request lands after a new label, at the top of the listing, pushing every page down by one.
        [`GET /repos/${REPO}/issues/events`]: listing(() => (++requested % 10 === 0 ? (state.events = [labeled(200 + ++newer, at(100 + newer)), ...state.events]) : state.events), 1),
      });

      const { events, cutAt } = await adapter(api).listActivity(since);

      expect(cutAt!.getTime()).toBeGreaterThan(since.getTime());
      const listed = new Set(events.map((e) => e.id));
      const owed = (state.events as { id: number; created_at: string }[]).filter((e) => Date.parse(e.created_at) >= since.getTime() && Date.parse(e.created_at) < cutAt!.getTime());
      expect(newer).toBeGreaterThan(1); // the listing did shift during the read
      expect(owed.length).toBeGreaterThan(0);
      for (const e of owed) expect(listed).toContain(`issue-event:${e.id}`);
    });

    it("answers with the earliest cut of any listing", async () => {
      const api = repoApi({ issues: tickets(), events: labels(), comments: [] }, 1);
      const { cutAt } = await adapter(api).listActivity(since);
      expect(cutAt).toEqual(new Date(at(7))); // Tickets are cut at 9, issue events at 7
    });

    it("gives the same answer from 304s as from the 200s, so a poll that failed after a cut rereads it all", async () => {
      const api = repoApi({ issues: tickets(), events: labels(), comments: [] }, 1);
      const calls: GitHubCall[] = [];
      const github = adapter(api, { onCall: (c) => calls.push(c) });
      const first = await github.listActivity(since);
      const firstCalls = calls.length;
      expect(await github.listActivity(since)).toEqual(first);
      expect(calls.slice(firstCalls).filter((c) => c.status === 304).length).toBeGreaterThan(0);
    });
  });

  it("bounds the cache, dropping the least recently used page", () => {
    const cache = new ListingCache(2);
    cache.set("a", { etag: "1", items: [] });
    cache.set("b", { etag: "2", items: [] });
    cache.get("a");
    cache.set("c", { etag: "3", items: [] });
    expect([cache.get("a")?.etag, cache.get("b")?.etag, cache.get("c")?.etag]).toEqual(["1", undefined, "3"]);
  });
});

describe("GitHub App adapter: reporting each GitHub request (#19)", () => {
  it("reports every request with its step, whether it writes, and GitHub's rate-limit headers, never a body or token", async () => {
    const api = fakeApi({
      "POST /repos/factory-org/target/issues/5/comments": new Response("{}", { status: 201, headers: { "x-ratelimit-remaining": "4990", "x-ratelimit-resource": "core" } }),
      "GET /repos/factory-org/target/pulls/9": { node_id: "PR_9", draft: true },
      "POST /graphql": { data: {} },
      "GET /repos/factory-org/target/contents/README.md": "# target\n",
    });
    const calls: GitHubCall[] = [];
    const github = adapter(api, { onCall: (c) => calls.push(c) });

    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "secret-looking body" });
    await github.markPullRequestReady({ repo: REPO, number: 9 });
    await github.readFile({ repo: REPO, ref: "main", path: "README.md" });

    expect(calls.filter((c) => !TOKEN_STEPS.includes(c.step))).toEqual([
      expect.objectContaining({ event: "github-call", step: "commentOnTicket", method: "POST", path: "/issues/5/comments", status: 201, write: true, rateLimitRemaining: 4990, rateLimitResource: "core" }),
      expect.objectContaining({ step: "markPullRequestReady", method: "GET", path: "/pulls/9", status: 200, write: false }),
      expect.objectContaining({ step: "markPullRequestReady", method: "POST", path: "/graphql", status: 200, write: true }),
      expect.objectContaining({ step: "readFile", method: "GET", path: "/contents/README.md", status: 200, write: false }),
    ]);
    const logged = JSON.stringify(calls);
    expect(logged).not.toContain("secret-looking body");
    expect(logged).not.toContain("ghs_test_");
    expect(logged).not.toContain("?ref=");
  });

  it("reports a secondary rate limit's retry-after, and keeps working when the listener throws", async () => {
    const api = fakeApi({
      "POST /repos/factory-org/target/issues/5/labels": new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), { status: 403, headers: { "retry-after": "60" } }),
      "GET /repos/factory-org/target/issues/5": { number: 5, title: "t", body: "b" },
    });
    const calls: GitHubCall[] = [];
    await expect(adapter(api, { onCall: (c) => calls.push(c) }).labelTicket({ repo: REPO, ticket: 5, label: "x" })).rejects.toThrow(/403/);
    expect(calls.filter((c) => !TOKEN_STEPS.includes(c.step))).toEqual([expect.objectContaining({ step: "labelTicket", status: 403, write: true, retryAfterSec: 60 })]);

    const throwing = adapter(api, { onCall: () => { throw new Error("listener broke"); } });
    expect(await throwing.readTicket({ repo: REPO, ticket: 5 })).toEqual({ title: "t", body: "b" });
  });

  it("throws a rate limit as GitHubRateLimitedError, with when to try again, even where a step reads GitHub's refusals (ADR-0011)", async () => {
    const before = Date.now();
    const secondary = fakeApi({
      "POST /repos/factory-org/target/issues/5/labels": new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), { status: 403, headers: { "retry-after": "60" } }),
    });
    const err = await adapter(secondary).labelTicket({ repo: REPO, ticket: 5, label: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubRateLimitedError);
    expect((err as GitHubRateLimitedError).until.getTime()).toBeGreaterThanOrEqual(before + 60_000);

    // A 403 on a fast-forward is a refusal the step reports (branch protection), unless it is a rate limit.
    const reset = Math.ceil(Date.now() / 1_000) + 600;
    const primary = fakeApi({
      "PATCH /repos/factory-org/target/git/refs/heads/main": new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } }),
    });
    const ff = await adapter(primary).fastForwardBranch({ repo: REPO, branch: "main", sha: SHA_B }).catch((e: unknown) => e);
    expect(ff).toBeInstanceOf(GitHubRateLimitedError);
    expect((ff as GitHubRateLimitedError).until).toEqual(new Date(reset * 1_000));

    const tooMany = fakeApi({ "POST /repos/factory-org/target/issues/5/comments": new Response("{}", { status: 429 }) });
    const limited = await adapter(tooMany).commentOnTicket({ repo: REPO, ticket: 5, body: "b" }).catch((e: unknown) => e);
    expect((limited as GitHubRateLimitedError).until.getTime()).toBeGreaterThanOrEqual(before + 60_000); // no header: a minute
  });
});

const TOKEN_STEPS = ["mintToken", "findInstallation"];

describe("GitHub App adapter: reporting token requests (#25)", () => {
  it("reports each step's token mint, and the installation lookup once per instance, as non-writes tagged with the step", async () => {
    const api = fakeApi({ [`POST /repos/${REPO}/issues/5/comments`]: {}, [`GET /repos/${REPO}/issues/5`]: { number: 5, title: "t", body: "b" } });
    const calls: GitHubCall[] = [];
    const github = adapter(api, { onCall: (c) => calls.push(c) });

    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "hi" });
    await github.readTicket({ repo: REPO, ticket: 5 });

    expect(calls.map((c) => [c.step, c.forStep, c.method, c.path, c.status, c.write])).toEqual([
      ["findInstallation", "commentOnTicket", "GET", "/installation", 200, false],
      ["mintToken", "commentOnTicket", "POST", "/app/installations/77/access_tokens", 200, false],
      ["commentOnTicket", undefined, "POST", "/issues/5/comments", 200, true],
      ["mintToken", "readTicket", "POST", "/app/installations/77/access_tokens", 200, false],
      ["readTicket", undefined, "GET", "/issues/5", 200, false],
    ]);
    expect(calls.every((c) => c.event === "github-call" && typeof c.durationMs === "number")).toBe(true);
  });

  it("never logs the minted token, the App JWT, or the requested permissions", async () => {
    const api = fakeApi({ [`POST /repos/${REPO}/issues/5/labels`]: {}, [`GET /repos/${REPO}/issues/5`]: { number: 5, title: "t", body: "b" } });
    const calls: GitHubCall[] = [];
    const github = adapter(api, { onCall: (c) => calls.push(c) });

    await github.labelTicket({ repo: REPO, ticket: 5, label: "x" });
    await github.readTicket({ repo: REPO, ticket: 5 });

    const logged = JSON.stringify(calls);
    expect(api.minted.length).toBe(2);
    for (const { token } of api.minted) expect(logged).not.toContain(token);
    const jwts = [...new Set(api.seen.filter((s) => s.path.startsWith("/app/") || s.path.endsWith("/installation")).map((s) => s.auth.replace("Bearer ", "")))];
    expect(jwts.length).toBeGreaterThan(0);
    for (const jwt of jwts) for (const part of jwt.split(".")) expect(logged).not.toContain(part);
    expect(logged).not.toContain("Bearer");
    expect(logged).not.toContain("ghs_");
    expect(logged).not.toContain("permissions");
    expect(logged).not.toMatch(/eyJ[A-Za-z0-9_-]+/); // no base64url JSON (a JWT header or payload) of any kind
  });

  it("reports a failed mint with GitHub's status and rate-limit headers before the step fails", async () => {
    const api = fakeApi();
    const failing: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/access_tokens")) {
        return new Response(JSON.stringify({ message: "rate limited" }), { status: 403, headers: { "retry-after": "30", "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" } });
      }
      return api.fetchFn(input, init);
    };
    const calls: GitHubCall[] = [];
    const tokens = new InstallationTokens({ appId: APP_ID, privateKey: async () => privateKey, fetch: failing });
    const github = new GitHubAppAdapter({ tokens, repos: [REPO], bundles: new DirectoryArtifactStore(tmpdir()), fetch: failing, onCall: (c) => calls.push(c) });

    await expect(github.readTicket({ repo: REPO, ticket: 5 })).rejects.toThrow(/403/);
    expect(calls.at(-1)).toEqual(expect.objectContaining({ step: "mintToken", forStep: "readTicket", status: 403, write: false, retryAfterSec: 30, rateLimitRemaining: 0, rateLimitResource: "core" }));
  });

  it("keeps minting when the listener throws", async () => {
    const api = fakeApi({ [`GET /repos/${REPO}/issues/5`]: { number: 5, title: "t", body: "b" } });
    const github = adapter(api, { onCall: () => { throw new Error("listener broke"); } });
    expect(await github.readTicket({ repo: REPO, ticket: 5 })).toEqual({ title: "t", body: "b" });
  });
});

describe("GitHub App adapter: reusing tokens across steps (#26)", () => {
  it("mints once per permission set, however many steps use it", async () => {
    const api = fakeApi({ [`POST /repos/${REPO}/issues/5/comments`]: {}, [`POST /repos/${REPO}/issues/5/labels`]: [], [`GET /repos/${REPO}/issues/5`]: { title: "t", body: "b" } });
    const github = adapter(api);
    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "a" });
    await github.labelTicket({ repo: REPO, ticket: 5, label: "l" });
    await github.readTicket({ repo: REPO, ticket: 5 });
    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "b" });
    expect(api.minted.map((m) => m.body.permissions)).toEqual([{ issues: "write" }, { issues: "read" }]);
    expect(api.seen.filter((s) => s.path.endsWith("/installation"))).toHaveLength(1);
  });

  it("drops a token GitHub answers 401 for, and retries the request once with a fresh one", async () => {
    let comments = 0;
    const api = fakeApi({
      [`POST /repos/${REPO}/issues/5/comments`]: () => (++comments === 2 ? Response.json({ message: "Bad credentials" }, { status: 401 }) : Response.json({})),
    });
    const calls: GitHubCall[] = [];
    const github = adapter(api, { onCall: (c) => calls.push(c) });
    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "a" });
    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "b" });

    expect(api.minted).toHaveLength(2);
    const posts = api.seen.filter((s) => s.path.endsWith("/comments")).map((s) => s.auth);
    expect(posts).toEqual([`Bearer ${api.minted[0]!.token}`, `Bearer ${api.minted[0]!.token}`, `Bearer ${api.minted[1]!.token}`]);
    expect(calls.filter((c) => c.step === "commentOnTicket").map((c) => c.status)).toEqual([200, 401, 200]);

    await github.commentOnTicket({ repo: REPO, ticket: 5, body: "c" });
    expect(api.minted).toHaveLength(2); // the fresh token is the one cached now
  });

  it("fails on a second 401 rather than minting again", async () => {
    const api = fakeApi({ [`GET /repos/${REPO}/issues/5`]: () => Response.json({ message: "Bad credentials" }, { status: 401 }) });
    const github = adapter(api);
    await expect(github.readTicket({ repo: REPO, ticket: 5 })).rejects.toThrow(/401/);
    expect(api.minted).toHaveLength(2);
    await expect(github.readTicket({ repo: REPO, ticket: 5 })).rejects.toThrow(/401/);
    expect(api.minted).toHaveLength(4); // and the rejected token isn't kept for the next step either
  });

  it("tells a git auth failure apart from other git failures", () => {
    expect(isGitAuthFailure("git ls-remote https://github.com/o/r.git failed (128): remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/o/r.git/'")).toBe(true);
    expect(isGitAuthFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe(true);
    expect(isGitAuthFailure("fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 401")).toBe(true);
    expect(isGitAuthFailure("! [rejected] abc -> refs/heads/agent/5 (non-fast-forward)")).toBe(false);
    expect(isGitAuthFailure("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com")).toBe(false);
  });
});

describe("GitHub App adapter: listCheckRuns (ADR-0019)", () => {
  const route = `GET /repos/${REPO}/commits/${SHA_A}/check-runs`;

  it("asks for one name's newest runs on the commit, in one request", async () => {
    const api = fakeApi({ [route]: { total_count: 0, check_runs: [] } });
    expect(await adapter(api).listCheckRuns({ repo: REPO, sha: SHA_A, name: "independent check" })).toEqual([]);

    const reads = api.seen.filter((s) => s.path.startsWith(`/repos/${REPO}/commits/`));
    expect(reads).toHaveLength(1);
    const url = new URL(`https://api.github.com${reads[0]!.path}`);
    expect(url.searchParams.get("check_name")).toBe("independent check");
    expect(url.searchParams.get("filter")).toBe("latest");
    expect(reads[0]!.method).toBe("GET");
  });

  it("gives each run's App slug, its status as pending or completed, and a conclusion only once completed", async () => {
    const api = fakeApi({
      [route]: {
        total_count: 5,
        check_runs: [
          { name: "ci", status: "completed", conclusion: "success", html_url: "https://github.com/x/runs/1", app: { id: 15368, slug: "github-actions" } },
          { name: "ci", status: "completed", conclusion: "failure", app: { id: 6030080, slug: "software-factory" } },
          { name: "ci", status: "in_progress", conclusion: null, app: { id: 1, slug: "other-ci" } },
          { name: "ci", status: "queued", conclusion: null, app: { id: 2, slug: "queued-ci" } },
          { name: "ci", status: "completed", conclusion: "success", app: null }, // no App to tell it from the factory's
          { name: "other", status: "completed", conclusion: "success", app: { id: 15368, slug: "github-actions" } },
        ],
      },
    });
    expect(await adapter(api).listCheckRuns({ repo: REPO, sha: SHA_A, name: "ci" })).toEqual([
      { name: "ci", app: "github-actions", status: "completed", conclusion: "success", url: "https://github.com/x/runs/1" },
      { name: "ci", app: "software-factory", status: "completed", conclusion: "failure" },
      { name: "ci", app: "other-ci", status: "pending" },
      { name: "ci", app: "queued-ci", status: "pending" },
    ]);
  });

  it("refuses a commit that isn't a full SHA, without minting a token", async () => {
    const api = fakeApi();
    await expect(adapter(api).listCheckRuns({ repo: REPO, sha: "main", name: "ci" })).rejects.toThrow(/invalid commit/);
    await expect(adapter(api).listCheckRuns({ repo: REPO, sha: `${SHA_A}/../x`, name: "ci" })).rejects.toThrow(/invalid commit/);
    expect(api.minted).toEqual([]);
  });

  it("fails on an error answer rather than report no checks", async () => {
    const api = fakeApi({ [route]: Response.json({ message: "Resource not accessible by integration" }, { status: 403 }) });
    await expect(adapter(api).listCheckRuns({ repo: REPO, sha: SHA_A, name: "ci" })).rejects.toThrow(/403/);
  });
});

describe("GitHub App adapter: readTicket", () => {
  it("reads a Ticket's title and body, and nothing for a PR or a missing Ticket", async () => {
    const api = fakeApi({
      "GET /repos/factory-org/target/issues/5": { number: 5, title: "Fix the widget", body: null },
      "GET /repos/factory-org/target/issues/6": { number: 6, title: "A PR", body: "b", pull_request: {} },
      "GET /repos/factory-org/target/issues/7": Response.json({ message: "Not Found" }, { status: 404 }),
    });
    const github = adapter(api);
    expect(await github.readTicket({ repo: REPO, ticket: 5 })).toEqual({ title: "Fix the widget", body: "" });
    expect(await github.readTicket({ repo: REPO, ticket: 6 })).toBeUndefined();
    expect(await github.readTicket({ repo: REPO, ticket: 7 })).toBeUndefined();
  });
});

describe("GitHub App adapter: pushBundle (against a local git remote)", () => {
  let dir: string;
  let remote: string;
  let work: string;
  let store: DirectoryArtifactStore;
  let main: string;
  let github: GitHubAppAdapter;
  let api: ReturnType<typeof fakeApi>;
  const ident = { name: "Test", email: "test@example.com" };
  let n = 0;

  async function bundle(parent: string | undefined, content: string): Promise<Bundle> {
    const head = await commitFiles({ cwd: work, ...(parent ? { parent } : {}), files: { "file.txt": content }, message: content, ident });
    const key = runKey(`run-${++n}`, "commits.bundle");
    const out = join(dir, `b${n}.bundle`);
    await createBundle({ cwd: work, head, ...(parent ? { base: parent } : {}), outPath: out });
    await store.put(key, await import("node:fs/promises").then((fs) => fs.readFile(out)));
    return { location: store.location(key), headSha: head, ...(parent ? { baseSha: parent } : {}) };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "push-test-"));
    remote = join(dir, "remote.git");
    work = join(dir, "work.git");
    store = new DirectoryArtifactStore(join(dir, "artifacts"));
    await git(["init", "--bare", "-q", remote], { cwd: dir });
    await git(["init", "--bare", "-q", work], { cwd: dir });
    main = await commitFiles({ cwd: work, files: { "README.md": "# target\n" }, message: "init", ident });
    await git(["push", "-q", remote, `${main}:refs/heads/main`], { cwd: work });
    api = fakeApi();
    github = adapter(api, { bundles: store, gitUrl: () => remote });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const tip = async (branch: string) => (await git(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: remote, allowFailure: true })).stdout.trim();

  it("creates, fast-forwards and re-pushes a branch, and rejects a push that isn't a fast-forward", async () => {
    const first = await bundle(main, "first");
    expect(await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true })).toEqual({ accepted: true });
    expect(await tip("agent/5")).toBe(first.headSha);

    const second = await bundle(first.headSha, "second");
    expect(await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: second, fastForwardOnly: true })).toEqual({ accepted: true });
    expect(await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: second, fastForwardOnly: true })).toEqual({ accepted: true });

    const sibling = await bundle(main, "sibling");
    expect(await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: sibling, fastForwardOnly: true })).toEqual({ accepted: false, reason: "non-fast-forward" });
    expect(await tip("agent/5")).toBe(second.headSha);

    for (const m of api.minted) expect(m.body).toEqual({ repositories: ["target"], permissions: { contents: "write" } });
  });

  it("reports the git requests a push and a seed fetch make to GitHub, and only the push as a write (#19)", async () => {
    const calls: GitHubCall[] = [];
    const reporting = adapter(api, { bundles: store, gitUrl: () => remote, onCall: (c) => calls.push(c) });
    const first = await bundle(main, "first");

    await reporting.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
    await reporting.fetchSeed({ repo: REPO, branch: "agent/5" });

    expect(calls.map((c) => [c.step, c.method, c.path, c.status, c.write])).toEqual([
      ["findInstallation", "GET", "/installation", 200, false],
      ["mintToken", "POST", "/app/installations/77/access_tokens", 200, false],
      ["pushBundle", "git ls-remote", "refs/heads/agent/5", 0, false],
      ["pushBundle", "git fetch", main, 0, false],
      ["pushBundle", "git push", "refs/heads/agent/5", 0, true],
      ["mintToken", "POST", "/app/installations/77/access_tokens", 200, false],
      ["fetchSeed", "git ls-remote", "refs/heads/agent/5", 0, false],
      ["fetchSeed", "git fetch", "refs/heads/agent/5", 0, false],
    ]);
    expect(calls.filter((c) => c.step === "mintToken").map((c) => c.forStep)).toEqual(["pushBundle", "fetchSeed"]);
  });

  it("fetchSeed bundles the branch tip, or main for a new branch, with a read-only token", async () => {
    const seeded = async (branch: string) => {
      const seed = await github.fetchSeed({ repo: REPO, branch });
      const into = join(dir, `seed-${++n}.git`);
      await git(["init", "--bare", "-q", into], { cwd: dir });
      const path = join(dir, `seed-${n}.bundle`);
      await import("node:fs/promises").then((fs) => fs.writeFile(path, seed.bytes));
      await git(["fetch", "-q", path, `${SEED_REF}:${SEED_REF}`], { cwd: into });
      return { baseSha: seed.baseSha, fetched: (await git(["rev-parse", SEED_REF], { cwd: into })).stdout.trim() };
    };
    expect(await seeded("agent/5")).toEqual({ baseSha: main, fetched: main });

    const first = await bundle(main, "first");
    await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
    expect(await seeded("agent/5")).toEqual({ baseSha: first.headSha, fetched: first.headSha });

    const reads = api.minted.filter((m) => m.body.permissions.contents === "read");
    expect(reads).toHaveLength(1); // both seeds share one read token (#26)
    for (const m of reads) expect(m.body).toEqual({ repositories: ["target"], permissions: { contents: "read" } });
  });

  it("fetchSeed carries main's current tip too, as refs/remotes/origin/main, so a Run can merge main in", async () => {
    const first = await bundle(main, "first");
    await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
    const moved = await commitFiles({ cwd: work, parent: main, files: { "other.txt": "landed" }, message: "main moved", ident });
    await git(["push", "-q", remote, `${moved}:refs/heads/main`], { cwd: work });

    const seed = await github.fetchSeed({ repo: REPO, branch: "agent/5" });
    const into = join(dir, "seed-main.git");
    await git(["init", "--bare", "-q", into], { cwd: dir });
    const path = join(dir, "seed-main.bundle");
    await import("node:fs/promises").then((fs) => fs.writeFile(path, seed.bytes));
    await git(["fetch", "-q", path, `${SEED_REF}:${SEED_REF}`, `${SEED_MAIN_REF}:${SEED_MAIN_REF}`], { cwd: into });

    expect(seed).toMatchObject({ baseSha: first.headSha, mainSha: moved });
    expect((await git(["rev-parse", SEED_REF, SEED_MAIN_REF], { cwd: into })).stdout.trim().split("\n")).toEqual([first.headSha, moved]);
  });

  it("fetchSeed cuts a delta against the snapshot's commit, carrying both the branch's and main's new commits", async () => {
    const snapshot = main; // the snapshot was built when main was here
    const first = await bundle(main, "first");
    await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
    const moved = await commitFiles({ cwd: work, parent: main, files: { "other.txt": "landed" }, message: "main moved", ident });
    await git(["push", "-q", remote, `${moved}:refs/heads/main`], { cwd: work });

    const seed = await github.fetchSeed({ repo: REPO, branch: "agent/5", since: snapshot });
    expect(seed).toMatchObject({ baseSha: first.headSha, mainSha: moved });
    expect(bundlePrerequisites(seed.bytes)).toEqual([snapshot]);

    // A Runner whose snapshot holds `snapshot` gets both tips from the delta.
    const into = join(dir, "seed-delta.git");
    await git(["init", "--bare", "-q", into], { cwd: dir });
    await git(["fetch", "-q", "--no-tags", remote, `${snapshot}:refs/heads/main`], { cwd: into });
    const path = join(dir, "seed-delta.bundle");
    await import("node:fs/promises").then((fs) => fs.writeFile(path, seed.bytes));
    await git(["fetch", "-q", path, `${SEED_REF}:${SEED_REF}`, `${SEED_MAIN_REF}:${SEED_MAIN_REF}`], { cwd: into });
    expect((await git(["rev-parse", SEED_REF, SEED_MAIN_REF], { cwd: into })).stdout.trim().split("\n")).toEqual([first.headSha, moved]);
  });

  it("fetchSeed sends nothing when the snapshot already holds both tips, and the full history for an unknown snapshot", async () => {
    expect((await github.fetchSeed({ repo: REPO, branch: "agent/5", since: main })).bytes).toHaveLength(0);
    const unknown = await github.fetchSeed({ repo: REPO, branch: "agent/5", since: "c".repeat(40) });
    expect(bundlePrerequisites(unknown.bytes)).toEqual([]);
  });

  describe("with a SeedCache: a kept repo per Target repo, so a seed fetch pulls only what is new (#42)", () => {
    let cache: SeedCache;
    let cached: GitHubAppAdapter;
    const kept = () => cache.dir(REPO);
    const packs = async () => (await readdir(join(kept(), "objects", "pack"))).filter((n) => n.endsWith(".pack"));
    const packObjects = async (pack: string) =>
      (await git(["verify-pack", "-v", join(kept(), "objects", "pack", pack)], { cwd: kept() })).stdout.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).length;
    /** The refs a Runner holding `has` (if any) ends up with after unbundling the seed. */
    async function unbundled(seed: { bytes: Uint8Array }, has?: string): Promise<string[]> {
      const into = join(dir, `seed-${++n}.git`);
      await git(["init", "--bare", "-q", into], { cwd: dir });
      if (has) await git(["fetch", "-q", "--no-tags", remote, `${has}:refs/heads/snapshot`], { cwd: into });
      const path = join(dir, `seed-${n}.bundle`);
      await writeFile(path, seed.bytes);
      await git(["fetch", "-q", path, `${SEED_REF}:${SEED_REF}`, `${SEED_MAIN_REF}:${SEED_MAIN_REF}`], { cwd: into });
      return (await git(["rev-parse", SEED_REF, SEED_MAIN_REF], { cwd: into })).stdout.trim().split("\n");
    }

    beforeEach(() => {
      cache = new SeedCache({ root: join(dir, "seed-cache") });
      cached = adapter(api, { bundles: store, gitUrl: () => remote, seedCache: cache });
    });

    it("fetches only the new commits into the kept repo, and cuts the same seeds as a fresh fetch", async () => {
      const first = await bundle(main, "first");
      await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
      expect(await unbundled(await cached.fetchSeed({ repo: REPO, branch: "agent/5" }))).toEqual([first.headSha, main]);
      expect(await packs()).toHaveLength(1);

      const moved = await commitFiles({ cwd: work, parent: main, files: { "other.txt": "landed" }, message: "main moved", ident });
      await git(["push", "-q", remote, `${moved}:refs/heads/main`], { cwd: work });
      const seed = await cached.fetchSeed({ repo: REPO, branch: "agent/5", since: main });

      const added = (await packs()).length === 2 ? await Promise.all((await packs()).map(packObjects)) : [];
      expect(Math.min(...added)).toBe(3); // the new commit, its tree and its blob, not the history again
      expect(bundlePrerequisites(seed.bytes)).toEqual([main]);
      expect(await unbundled(seed, main)).toEqual([first.headSha, moved]);
      const fresh = await github.fetchSeed({ repo: REPO, branch: "agent/5", since: main });
      expect({ ...fresh, bytes: bundlePrerequisites(fresh.bytes) }).toEqual({ ...seed, bytes: bundlePrerequisites(seed.bytes) });
    });

    it("takes each seed's tips from that fetch, never from the kept repo's earlier refs", async () => {
      const first = await bundle(main, "first");
      await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
      expect((await cached.fetchSeed({ repo: REPO, branch: "agent/5" })).baseSha).toBe(first.headSha);

      // Another Ticket's new branch starts from main, and a deleted branch does too.
      expect((await cached.fetchSeed({ repo: REPO, branch: "agent/6" })).baseSha).toBe(main);
      await git(["push", "-q", remote, `:refs/heads/agent/5`], { cwd: work });
      const seed = await cached.fetchSeed({ repo: REPO, branch: "agent/5" });
      expect(seed).toMatchObject({ baseSha: main, mainSha: main });
      expect(await unbundled(seed)).toEqual([main, main]);
    });

    it("sends the full history when main was rewritten, though the kept repo still holds the snapshot's commit", async () => {
      await cached.fetchSeed({ repo: REPO, branch: "main" });
      const rewritten = await commitFiles({ cwd: work, files: { "README.md": "# rewritten\n" }, message: "new root", ident });
      await git(["push", "-q", "--force", remote, `${rewritten}:refs/heads/main`], { cwd: work });

      const seed = await cached.fetchSeed({ repo: REPO, branch: "agent/5", since: main });
      expect((await git(["cat-file", "-e", `${main}^{commit}`], { cwd: kept(), allowFailure: true })).code).toBe(0);
      expect(bundlePrerequisites(seed.bytes)).toEqual([]);
      expect(await unbundled(seed)).toEqual([rewritten, rewritten]);
    });

    it("wipes a damaged kept repo and fetches it again from nothing", async () => {
      await cached.fetchSeed({ repo: REPO, branch: "main" });
      // A fetch killed mid-way (the Lambda's timeout, say) can leave a ref locked.
      await writeFile(join(kept(), SEED_REF + ".lock"), "");
      const first = await bundle(main, "first");
      await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });

      const seed = await cached.fetchSeed({ repo: REPO, branch: "agent/5" });
      expect(await unbundled(seed)).toEqual([first.headSha, main]);
      expect(await readdir(join(kept(), "refs", "heads"))).not.toContain("factory-seed.lock");
      expect(await packs()).toHaveLength(1); // fetched again from nothing, not added to the damaged repo
    });

    it("serves concurrent seeds of one repo one at a time, each with its own tips", async () => {
      const first = await bundle(main, "first");
      await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
      const seeds = await Promise.all(["agent/5", "agent/6", "agent/5", "main"].map((branch) => cached.fetchSeed({ repo: REPO, branch })));
      expect(seeds.map((s) => s.baseSha)).toEqual([first.headSha, main, first.headSha, main]);
      for (const seed of seeds) expect((await unbundled(seed))[0]).toBe(seed.baseSha);
    });

    it("keeps no token in the kept repo, and combines small packs as fetches add them", async () => {
      cache = new SeedCache({ root: join(dir, "seed-cache"), maxPacks: 2 });
      cached = adapter(api, { bundles: store, gitUrl: () => remote, seedCache: cache });
      let parent = main;
      for (let i = 0; i < 5; i++) {
        parent = await commitFiles({ cwd: work, parent, files: { "count.txt": String(i) }, message: `main ${i}`, ident });
        await git(["push", "-q", remote, `${parent}:refs/heads/main`], { cwd: work });
        expect((await cached.fetchSeed({ repo: REPO, branch: "main" })).mainSha).toBe(parent);
      }
      expect((await packs()).length).toBeLessThanOrEqual(3);
      const files = (await readdir(kept(), { recursive: true })).map(String);
      for (const file of files) {
        const path = join(kept(), file);
        if (!(await stat(path)).isFile()) continue;
        const content = await readFile(path);
        expect(content.includes("ghs_test_") || content.includes(Buffer.from("x-access-token:").toString("base64"))).toBe(false);
      }
    });
  });

  it("pushes a merge commit whose bundle needs both the branch tip and main's tip", async () => {
    const first = await bundle(main, "first");
    await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: first, fastForwardOnly: true });
    const moved = await commitFiles({ cwd: work, parent: main, files: { "other.txt": "landed" }, message: "main moved", ident });
    await git(["push", "-q", remote, `${moved}:refs/heads/main`], { cwd: work });
    const merge = await commitFiles({ cwd: work, parent: first.headSha, mergeParents: [moved], files: { "other.txt": "landed" }, message: "merge main", ident });
    const out = join(dir, "merge.bundle");
    await createBundle({ cwd: work, head: merge, base: first.headSha, excludes: [moved], outPath: out });
    const key = runKey("run-merge", "commits.bundle");
    await store.put(key, await import("node:fs/promises").then((fs) => fs.readFile(out)));

    const pushed = await github.pushBundle({ repo: REPO, branch: "agent/5", bundle: { location: store.location(key), headSha: merge, baseSha: first.headSha }, fastForwardOnly: true });

    expect(pushed).toEqual({ accepted: true });
    expect(await tip("agent/5")).toBe(merge);
  });

  it("fetchSeed refuses repos that aren't Target repos, without minting a token", async () => {
    await expect(github.fetchSeed({ repo: "someone/else", branch: "main" })).rejects.toThrow();
    expect(api.minted).toHaveLength(0);
  });

  it("refuses a bundle location outside the artifact store", async () => {
    const bad = { location: "file:///etc/passwd", headSha: main };
    await expect(github.pushBundle({ repo: REPO, branch: "agent/5", bundle: bad, fastForwardOnly: true })).rejects.toThrow(/outside the artifact store/);
  });

  it("refuses a bundle that doesn't hold the commit it names", async () => {
    const real = await bundle(main, "real");
    const lying = { ...real, headSha: "0".repeat(40) };
    await expect(github.pushBundle({ repo: REPO, branch: "agent/6", bundle: lying, fastForwardOnly: true })).rejects.toThrow(/cat-file/);
    expect(await tip("agent/6")).toBe("");
  });
});

describe("GitHub App adapter: transient failures are named for the Run workflow to retry (#31)", () => {
  /** What undici's fetch throws when the connection fails: a TypeError whose cause carries the socket's error code. */
  const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${code}`), { code }) });

  it("names a step's network error GitHubTransientError, keeping the cause's code", async () => {
    const api = fakeApi();
    const failing: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/comments")) throw fetchFailed("ETIMEDOUT");
      return api.fetchFn(input, init);
    };
    const err = await adapter(api, { fetch: failing }).commentOnTicket({ repo: REPO, ticket: 5, body: "hi" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubTransientError);
    expect(err).toMatchObject({ name: TRANSIENT_ERROR });
    expect((err as Error).message).toMatch(/POST \/repos\/factory-org\/target\/issues\/5\/comments.*ETIMEDOUT/);
  });

  it("names a body cut off mid-read a transient error too", async () => {
    const api = fakeApi();
    const failing: typeof fetch = async (input, init) => {
      if (!new URL(String(input)).pathname.endsWith("/pulls")) return api.fetchFn(input, init);
      const cut = Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
      return Object.assign(new Response("[]"), { text: () => Promise.reject(cut) });
    };
    await expect(adapter(api, { fetch: failing }).findPullRequest({ repo: REPO, head: "agent/5" })).rejects.toBeInstanceOf(GitHubTransientError);
  });

  for (const status of [500, 502, 503, 504]) {
    it(`names a GitHub ${status} GitHubTransientError, never a step's answer`, async () => {
      const api = fakeApi({
        [`POST /repos/${REPO}/check-runs`]: () => Response.json({ message: "Server Error" }, { status }),
        [`PATCH /repos/${REPO}/git/refs/heads/main`]: () => Response.json({ message: "Server Error" }, { status }),
      });
      const g = adapter(api);
      const check = await g.postCheckRun({ repo: REPO, headSha: SHA_A, name: "verify", conclusion: "success", summary: "ok" }).catch((e: unknown) => e);
      expect(check).toBeInstanceOf(GitHubTransientError);
      expect(check).toMatchObject({ name: TRANSIENT_ERROR, status });
      // A step that reads GitHub's refusals itself still never takes a server error for one.
      await expect(g.fastForwardBranch({ repo: REPO, branch: "main", sha: SHA_B })).rejects.toBeInstanceOf(GitHubTransientError);
    });
  }

  it("leaves errors a retry won't fix as they were", async () => {
    const api = fakeApi({ [`POST /repos/${REPO}/check-runs`]: () => Response.json({ message: "Validation Failed" }, { status: 422 }) });
    const err = await adapter(api).postCheckRun({ repo: REPO, headSha: SHA_A, name: "verify", conclusion: "success", summary: "ok" }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GitHubTransientError);
    expect((err as Error).name).toBe("GitHubApiError");
  });

  it("names a git push that can't reach GitHub a transient error, not a refused push for a human", async () => {
    const dir = await mkdtemp(join(tmpdir(), "push-unreachable-"));
    try {
      const store = new DirectoryArtifactStore(join(dir, "artifacts"));
      const key = runKey("run-1", "commits.bundle");
      await store.put(key, new Uint8Array());
      // Nothing listens on localhost's port 9 (discard), so git can't connect.
      const g = adapter(fakeApi(), { bundles: store, gitUrl: () => "http://127.0.0.1:9/target.git" });
      const err = await g.pushBundle({ repo: REPO, branch: "agent/5", bundle: { location: store.location(key), headSha: SHA_A }, fastForwardOnly: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitHubTransientError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tells git's network failures from its refusals", () => {
    expect(isGitNetworkFailure("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com")).toBe(true);
    expect(isGitNetworkFailure("fatal: unable to access 'http://127.0.0.1:9/t.git/': Failed to connect to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server")).toBe(true);
    expect(isGitNetworkFailure("error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502\nfatal: the remote end hung up unexpectedly")).toBe(true);
    expect(isGitNetworkFailure("fatal: unable to access 'https://github.com/o/r.git/': Recv failure: Connection reset by peer")).toBe(true);
    expect(isGitNetworkFailure("fatal: unable to access 'https://github.com/o/r.git/': Operation timed out after 300000 milliseconds")).toBe(true);
    expect(isGitNetworkFailure("! [rejected] abc -> refs/heads/agent/5 (non-fast-forward)")).toBe(false);
    expect(isGitNetworkFailure("! [remote rejected] abc -> refs/heads/main (protected branch hook declined)")).toBe(false);
    expect(isGitNetworkFailure("fatal: Authentication failed for 'https://github.com/o/r.git/'")).toBe(false);
    expect(isGitNetworkFailure("fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403")).toBe(false);
    expect(isGitNetworkFailure("error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly")).toBe(false);
    expect(isGitNetworkFailure("error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: early EOF")).toBe(true);
  });
});
