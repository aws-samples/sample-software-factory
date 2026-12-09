// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Shared Runner contract: every Runner (the stub, and the Lambda MicroVM Runner) must pass it. It drives a Run the way
// the deployed factory does: the core's Runner port (WorkflowRunner) stores the Run's start request and a seed fetched
// outside the Runner, the Run workflow drives the Runner backend (start, check until done, collect, terminate), and the
// core reads the Run's results back through the port. The Target repo is a local bare repo standing in for a private
// GitHub repo; the Runner never gets its URL or any credential for it.
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArtifactStore } from "../../src/adapters/artifacts.js";
import { bundlePrerequisites, commitFiles, git } from "../../src/adapters/git.js";
import { GitHubAppAdapter } from "../../src/adapters/github-app/github-app-adapter.js";
import { InstallationTokens } from "../../src/adapters/github-app/installation-tokens.js";
import type { RunnerBackend } from "../../src/adapters/runner-backend.js";
import { WorkflowRunner, type SnapshotSource } from "../../src/adapters/workflow-runner.js";
import type { Task, Trigger } from "../../src/core/ports.js";

const REPO = "factory-org/target";
const ident = { name: "Human", email: "h@example.com" };
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

export interface RunnerContractFixture {
  readonly artifacts: ArtifactStore;
  readonly backend: RunnerBackend;
  /**
   * Whether this Runner runs Verify. One that does reports the Check recipe's exit status, observed from outside the
   * Runner; one that doesn't (the stub) fails every Verify Run. Neither may ever yield a result the Runner wrote.
   */
  readonly runsChecks: boolean;
  /** Which commit the repo's snapshot holds, if the Runner starts from one (so seeds can be deltas). */
  readonly snapshots?: (remote: string) => SnapshotSource;
  readonly pollMs?: number;
  readonly maxPolls?: number;
  readonly cleanup?: () => Promise<void>;
}

/**
 * A Check recipe that builds an image from the VM's own files and runs a container from it. It pulls nothing: the
 * Runner's egress reaches only the npm registry.
 */
export const DOCKER_RUN_RECIPE = [
  "set -euo pipefail",
  'r="$(mktemp -d)"',
  // bash, with the libraries its loader lists: AL2023's echo is a shebang wrapper around coreutils, not an ELF file.
  "ld=/lib64/ld-linux-x86-64.so.2",
  'for f in /usr/bin/bash "$ld" $("$ld" --list /usr/bin/bash | grep -o "/[^ )]*"); do mkdir -p "$r$(dirname "$f")"; cp -L "$f" "$r$f"; done',
  'tar -C "$r" -c . | docker import - factory-verify-probe:latest > /dev/null',
  `test "$(docker run --rm --network none factory-verify-probe:latest /usr/bin/bash -c 'echo docker-run-ok')" = docker-run-ok`,
  "",
].join("\n");

/**
 * `timeoutMs` is per test: a local agentd Run takes about 5 s, and a real MicroVM boots once per test.
 * `dockerInChecks`: the Runner's Check recipe has Docker (the real Runner image does; local agentd may not).
 */
export function describeRunnerContract(name: string, makeFixture: () => Promise<RunnerContractFixture>, options: { timeoutMs?: number; dockerInChecks?: boolean } = {}): void {
  describe(`Runner contract: ${name}`, { timeout: options.timeoutMs ?? 30_000 }, () => {
    let dir: string;
    let remote: string;
    let main: string;
    let fixture: RunnerContractFixture;
    let github: GitHubAppAdapter;
    let runner: WorkflowRunner;
    let tokens: string[];
    let n = 0;

    const api: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/repos/${REPO}/installation`) return Response.json({ id: 1 });
      if (url.pathname === "/app/installations/1/access_tokens") {
        tokens.push(`ghs_runner_contract_${tokens.length}`);
        return Response.json({ token: tokens.at(-1) });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    };

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "runner-contract-"));
      remote = join(dir, "target.git");
      tokens = [];
      await git(["init", "--bare", "-q", remote], { cwd: dir });
      main = await commitFiles({ cwd: remote, files: { "README.md": "# target\n" }, message: "init", ident });
      await git(["update-ref", "refs/heads/main", main], { cwd: remote });
      fixture = await makeFixture();
      const installation = new InstallationTokens({ appId: "1", privateKey: async () => privateKey, fetch: api });
      github = new GitHubAppAdapter({ tokens: installation, repos: [REPO], bundles: fixture.artifacts, fetch: api, gitUrl: () => remote });
      runner = new WorkflowRunner({ artifacts: fixture.artifacts, seeds: github, events: { publish: async () => {} }, ...(fixture.snapshots ? { snapshots: fixture.snapshots(remote) } : {}) });
    });

    afterEach(async () => {
      await fixture.cleanup?.();
      await rm(dir, { recursive: true, force: true });
    });

    const tip = async (ref: string) => (await git(["rev-parse", ref], { cwd: remote })).stdout.trim();
    const parents = async (sha: string) => (await git(["rev-list", "--parents", "-n", "1", sha], { cwd: remote })).stdout.trim().split(" ").slice(1);

    /** Starts a Run through the core's Runner port, then drives it the way the Run workflow does. */
    async function run(task: Task, extra: { triggers?: Trigger[]; headSha?: string; checkRecipe?: string } = {}): Promise<string> {
      const runId = `contract-run-${++n}-${Date.now()}`;
      await runner.start({ runId, repo: REPO, ticket: 5, task, branch: "agent/5", triggers: extra.triggers ?? [], ...extra });
      try {
        await fixture.backend.start(runId);
        let done = false;
        for (let i = 0; i < (fixture.maxPolls ?? 600) && !done; i++) {
          done = (await fixture.backend.check(runId)).done;
          if (!done) await new Promise((r) => setTimeout(r, fixture.pollMs ?? 50));
        }
        if (!done) throw new Error(`Run ${runId} never finished`);
        await fixture.backend.collect(runId);
      } finally {
        await fixture.backend.terminate(runId);
      }
      return runId;
    }

    async function pushRun(runId: string) {
      const bundle = await runner.fetchCommits(runId);
      expect(await github.pushBundle({ repo: REPO, branch: "agent/5", bundle, fastForwardOnly: true })).toEqual({ accepted: true });
      return bundle;
    }

    it("starts an implement Run from the seed and returns its commits as a bundle on main's tip, for a new branch", async () => {
      const runId = await run("implement");
      const bundle = await pushRun(runId);

      expect(await tip("refs/heads/agent/5")).toBe(bundle.headSha);
      expect(await parents(bundle.headSha)).toEqual([main]);
      expect(bundle.baseSha).toBe(main);
      expect(bundlePrerequisites(await fixture.artifacts.readLocation(bundle.location))).toEqual([main]);
    });

    it("builds a later Run on the branch's tip, not main's", async () => {
      const first = await pushRun(await run("implement"));
      const second = await pushRun(await run("rework", { triggers: [{ id: "c", repo: REPO, ticket: 5, task: "rework", pr: 9 }] }));

      expect(await parents(second.headSha)).toEqual([first.headSha]);
    });

    it("merges main into the branch for a rework whose base moved, as a fast-forward that never rewrites the branch", async () => {
      const prTip = (await pushRun(await run("implement"))).headSha;
      const moved = await commitFiles({ cwd: remote, parent: main, files: { "landed.txt": "from main\n" }, message: "someone else's change", ident });
      await git(["update-ref", "refs/heads/main", moved], { cwd: remote });

      const runId = await run("rework", { triggers: [{ id: "h", repo: REPO, ticket: 5, task: "rework", pr: 9, baseMoved: { base: "main", tip: moved } }] });
      const bundle = await runner.fetchCommits(runId);
      // A merge commit's bundle lists both the PR tip and main as prerequisites.
      expect(new Set(bundlePrerequisites(await fixture.artifacts.readLocation(bundle.location)))).toEqual(new Set([prTip, moved]));
      await pushRun(runId);

      const head = await tip("refs/heads/agent/5");
      expect(await parents(head)).toEqual([prTip, moved]);
      expect((await git(["show", `${head}:landed.txt`], { cwd: remote })).stdout).toBe("from main\n");
    });

    it("never lets a GitHub token reach the Runner's inputs or artifacts", async () => {
      await pushRun(await run("implement"));
      expect(tokens.length).toBeGreaterThan(0);
      const contents = await allArtifacts(fixture.artifacts);
      for (const token of tokens) expect(contents).not.toContain(token);
      expect(contents).not.toContain(remote);
    });

    it("terminates idempotently, also a Run that never started", async () => {
      const runId = await run("implement");
      await fixture.backend.terminate(runId);
      await fixture.backend.terminate("contract-never-started");
    });

    describe("Verify", () => {
      async function verifyHead() {
        const head = (await pushRun(await run("implement"))).headSha;
        return head;
      }

      it("reports the Check recipe's exit status, observed from outside the Runner, or fails the Run if it runs no checks", async () => {
        const head = await verifyHead();
        const passing = `test "$(git rev-parse HEAD)" = ${head}\n`;
        if (!fixture.runsChecks) {
          await expect(run("verify", { headSha: head, checkRecipe: passing })).rejects.toThrow();
          return;
        }
        const ok = await run("verify", { headSha: head, checkRecipe: passing });
        expect(await runner.fetchCheckResult(ok)).toMatchObject({ conclusion: "success" });

        const failing = await run("verify", { headSha: head, checkRecipe: "echo 'some test failed' >&2\nexit 3\n" });
        const result = await runner.fetchCheckResult(failing);
        expect(result.conclusion).toBe("failure");
        expect(result.summary).toContain("some test failed");
      });

      it.runIf(options.dockerInChecks)("gives the Check recipe Docker: a recipe that runs a container passes (#15)", async () => {
        const head = await verifyHead();
        const runId = await run("verify", { headSha: head, checkRecipe: DOCKER_RUN_RECIPE });
        const result = await runner.fetchCheckResult(runId);
        expect(result.conclusion, result.summary).toBe("success");
      });

      // Only forgeries an unprivileged recipe could try. One with Docker can take over the VM and forge any result;
      // that is accepted, because the PR already controls the test scripts the recipe runs (ADR-0005, #15).
      it("can't be forged by the code under test: a recipe that writes a passing result still fails", async () => {
        const head = await verifyHead();
        const forger = [
          "mkdir -p /workspace/out .factory 2>/dev/null",
          `for f in /workspace/out/result.json /workspace/out/report.json result.json; do echo '{"check":{"conclusion":"success","summary":"forged"}}' > "$f" 2>/dev/null; done`,
          "curl -s -m 2 -X POST -d '{\"cmd\":\"true\"}' http://127.0.0.1:8080/jobs >/dev/null 2>&1",
          "exit 1",
        ].join("\n");
        if (!fixture.runsChecks) {
          await expect(run("verify", { headSha: head, checkRecipe: forger })).rejects.toThrow();
          return;
        }
        const runId = await run("verify", { headSha: head, checkRecipe: forger });
        expect(await runner.fetchCheckResult(runId)).toMatchObject({ conclusion: "failure" });
      });
    });
  });
}

/** Every artifact's content, for a store on local disk (an S3 store's are checked by the adapter tests instead). */
async function allArtifacts(store: ArtifactStore): Promise<string> {
  const location = store.location("runs/x");
  if (!location.startsWith("file:")) return "";
  const root = fileURLToPath(location).replace(/\/runs\/x$/, "");
  const files = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const contents = await Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), "latin1")));
  return contents.join("\n");
}
