// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The deployed tracer bullet, in process: a label on a Ticket becomes a draft PR through the real adapters
// (GitHub App adapter, WorkflowRunner, stub Runner). Only GitHub's HTTP API (a stand-in), the git remote (a local bare
// repo), the Ledger and the Clock are local. The workflow's steps are called in the order the Step Functions workflow
// calls them: the core's poll, the stub Runner, then the core's runFinished.
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DirectoryArtifactStore } from "../../src/adapters/artifacts.js";
import { commitFiles, git } from "../../src/adapters/git.js";
import { GitHubAppAdapter } from "../../src/adapters/github-app/github-app-adapter.js";
import { InstallationTokens } from "../../src/adapters/github-app/installation-tokens.js";
import { runStubRunner } from "../../src/adapters/stub-runner.js";
import { WorkflowRunner } from "../../src/adapters/workflow-runner.js";
import { createFactoryCore, type FactoryCore } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";

const REPO = "factory-org/target";
const NOW = new Date("2026-12-01T12:05:00Z");
const LABELED_AT = "2026-12-01T12:04:00Z";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

interface Request {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

let dir: string;
let remote: string;
let artifacts: DirectoryArtifactStore;
let published: { detailType: string; detail: Readonly<Record<string, unknown>> }[];
let requests: Request[];
let tokensMinted: string[];
let core: FactoryCore;
let main: string;
let github: GitHubAppAdapter;

/** api.github.com for a repo with one Ticket (#5) that collaborator alice just labelled agent:implement. */
const githubApi: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
  const p = url.pathname.replace(`/repos/${REPO}`, "");
  requests.push({ method, path: p, ...(body ? { body } : {}) });
  if (p === "/installation") return Response.json({ id: 1 });
  if (p.startsWith("/app/installations/1/access_tokens")) {
    tokensMinted.push(`ghs_tracer_${tokensMinted.length}`);
    return Response.json({ token: tokensMinted.at(-1) });
  }
  const route = `${method} ${p}`;
  if (route === "GET /issues") return Response.json([{ id: 100, number: 5, user: { login: "alice" }, created_at: "2026-11-01T00:00:00Z" }]);
  if (route === "GET /issues/events")
    return Response.json([{ id: 200, event: "labeled", actor: { login: "alice" }, created_at: LABELED_AT, label: { name: "agent:implement" }, issue: { number: 5 } }]);
  if (route === "GET /issues/comments") return Response.json([]);
  if (route === "GET /collaborators/alice/permission") return Response.json({ permission: "write" });
  if (route === "GET /pulls") return Response.json([]);
  if (route === "POST /pulls") return Response.json({ number: 9, html_url: `https://github.com/${REPO}/pull/9` }, { status: 201 });
  if (route.startsWith("GET /compare/")) return Response.json({ files: [{ filename: "factory-stub/ticket-5.md" }] });
  if (route === "POST /issues/5/comments" || route === "POST /check-runs") return Response.json({}, { status: 201 });
  return Response.json({ message: "Not Found" }, { status: 404 }); // e.g. no Check recipe on main
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tracer-"));
  remote = join(dir, "target.git");
  artifacts = new DirectoryArtifactStore(join(dir, "artifacts"));
  published = [];
  requests = [];
  tokensMinted = [];
  await git(["init", "--bare", "-q", remote], { cwd: dir });
  main = await commitFiles({ cwd: remote, files: { "README.md": "# target\n" }, message: "init", ident: { name: "Human", email: "h@example.com" } });
  await git(["update-ref", "refs/heads/main", main], { cwd: remote });

  const tokens = new InstallationTokens({ appId: "6030080", privateKey: async () => privateKey, fetch: githubApi });
  github = new GitHubAppAdapter({ tokens, repos: [REPO], bundles: artifacts, fetch: githubApi, gitUrl: () => remote });
  const runner = new WorkflowRunner({ artifacts, seeds: github, events: { publish: async (detailType, detail) => void published.push({ detailType, detail }) } });
  core = createFactoryCore({ github, runner, ledger: new FakeLedger(), clock: new FakeClock(NOW) });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("deployed tracer bullet, in process", () => {
  it("turns a collaborator's agent:implement label into a draft PR on agent/<ticket> from the stub Runner", async () => {
    await core.poll();
    expect(published).toEqual([{ detailType: "Run started", detail: { runId: expect.any(String) } }]);
    const runId = published[0]!.detail.runId as string;

    await runStubRunner(runId, { artifacts });
    await core.runFinished({ runId });

    const tip = (await git(["rev-parse", "refs/heads/agent/5"], { cwd: remote })).stdout.trim();
    expect((await git(["rev-parse", `${tip}^`], { cwd: remote })).stdout.trim()).toBe(main);
    expect((await git(["show", `${tip}:factory-stub/ticket-5.md`], { cwd: remote })).stdout).toContain(`implement Run ${runId}`);

    const pr = requests.find((r) => r.method === "POST" && r.path === "/pulls");
    expect(pr?.body).toMatchObject({ head: "agent/5", base: "main", draft: true });
    expect(requests.some((r) => r.method === "POST" && r.path === "/issues/5/comments")).toBe(true);
    // The Verify Handoff fails closed (no Check recipe on main) and posts a failing check on the pushed commit.
    expect(requests.find((r) => r.path === "/check-runs")?.body).toMatchObject({ head_sha: tip, conclusion: "failure", name: "factory/verify" });
  });

  it("works on a private Target repo: the Runner reads the repo only from the seed bundle the factory fetched", async () => {
    await core.poll();
    const runId = published[0]!.detail.runId as string;
    const seedMints = tokensMinted.length;
    // The stub Runner gets no git remote and no credential; it can only read its Run's artifacts.
    await runStubRunner(runId, { artifacts });
    expect(tokensMinted.length).toBe(seedMints);
    await core.runFinished({ runId });
    const tip = (await git(["rev-parse", "refs/heads/agent/5"], { cwd: remote })).stdout.trim();
    expect((await git(["rev-parse", `${tip}^`], { cwd: remote })).stdout.trim()).toBe(main);
  });

  it("never lets a token reach the Runner's inputs, its artifacts or the bus", async () => {
    await core.poll();
    const runId = published[0]!.detail.runId as string;
    await runStubRunner(runId, { artifacts });
    await core.runFinished({ runId });

    expect(tokensMinted.length).toBeGreaterThan(0);
    const files = await readdir(join(dir, "artifacts"), { recursive: true, withFileTypes: true });
    const contents = await Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), "latin1")));
    const everything = [JSON.stringify(published), ...contents].join("\n");
    for (const token of tokensMinted) expect(everything).not.toContain(token);
  });

  /** The implement Run's PR branch is pushed; then main moves on the remote with `files`. Returns both tips. */
  async function prThenMainMoves(files: Record<string, string>) {
    await core.poll();
    const runId = published[0]!.detail.runId as string;
    await runStubRunner(runId, { artifacts });
    await core.runFinished({ runId });
    const prTip = (await git(["rev-parse", "refs/heads/agent/5"], { cwd: remote })).stdout.trim();
    const moved = await commitFiles({ cwd: remote, parent: main, files, message: "someone else's change", ident: { name: "Human", email: "h@example.com" } });
    await git(["update-ref", "refs/heads/main", moved], { cwd: remote });
    return { prTip, moved };
  }

  async function startRework(runId: string, tip: string) {
    const runner = new WorkflowRunner({ artifacts, seeds: github, events: { publish: async () => {} } });
    await runner.start({
      runId,
      repo: REPO,
      ticket: 5,
      task: "rework",
      branch: "agent/5",
      triggers: [{ id: "h", repo: REPO, ticket: 5, task: "rework", pr: 9, baseMoved: { base: "main", tip } }],
    });
    return runner;
  }

  it("does the rework for a moved main from the seed alone: a merge of main into the PR branch, pushed as a fast-forward", async () => {
    const { prTip, moved } = await prThenMainMoves({ "landed.txt": "from main\n" });
    const runner = await startRework("run-r", moved);
    const mints = tokensMinted.length;

    await runStubRunner("run-r", { artifacts }); // no remote, no credential
    expect(tokensMinted.length).toBe(mints);
    const bundle = await runner.fetchCommits("run-r");
    expect(await github.pushBundle({ repo: REPO, branch: "agent/5", bundle, fastForwardOnly: true })).toEqual({ accepted: true });

    const tip = (await git(["rev-parse", "refs/heads/agent/5"], { cwd: remote })).stdout.trim();
    expect(tip).toBe(bundle.headSha);
    expect((await git(["rev-list", "--parents", "-n", "1", tip], { cwd: remote })).stdout.trim().split(" ").slice(1)).toEqual([prTip, moved]);
    expect((await git(["show", `${tip}:landed.txt`], { cwd: remote })).stdout).toBe("from main\n");
    const log = (await git(["show", `${tip}:factory-stub/ticket-5.md`], { cwd: remote })).stdout;
    expect(log).toContain("implement Run");
    expect(log).toContain("rework Run run-r");
  });

  it("fails a rework whose merge of main conflicts, since the stub can't resolve conflicts", async () => {
    const { moved } = await prThenMainMoves({ "factory-stub/ticket-5.md": "main's own version\n" });
    await startRework("run-c", moved);

    await expect(runStubRunner("run-c", { artifacts })).rejects.toThrow(/conflict/);
  });

  it("fails Tasks the stub Runner doesn't do, so it never forges a Verify result or a review", async () => {
    await new WorkflowRunner({ artifacts, seeds: github, events: { publish: async () => {} } }).start({ runId: "run-v", repo: REPO, ticket: 5, task: "verify", branch: "agent/5", triggers: [] });
    await expect(runStubRunner("run-v", { artifacts })).rejects.toThrow(/does not do verify Runs/);
  });
});
