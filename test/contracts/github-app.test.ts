// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The GitHub contract against the GitHub App adapter on a real test repo. Opt-in, and it spends write budget:
//   SF_GITHUB_CONTRACT_REPO              owner/name of a test repo with the App installed (not a busy Target repo)
//   SF_GITHUB_CONTRACT_APP_ID            the App's ID
//   SF_GITHUB_CONTRACT_PRIVATE_KEY_FILE  path to a local copy of the App's PEM private key (kept out of the repo)
//   SF_GITHUB_CONTRACT_TICKET            an open issue number the suite may comment on and label
//   SF_GITHUB_CONTRACT_COLLABORATOR      a login with write access
//   SF_GITHUB_CONTRACT_APP_LOGIN         the App's bot login, e.g. my-app[bot]
// Optional: SF_GITHUB_CONTRACT_OUTSIDER (default octocat), SF_GITHUB_CONTRACT_MAIN_FILE (default README.md).
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { DirectoryArtifactStore, runKey } from "../../src/adapters/artifacts.js";
import { commitFiles, createBundle, git, gitConfigEnv } from "../../src/adapters/git.js";
import { GitHubAppAdapter } from "../../src/adapters/github-app/github-app-adapter.js";
import { InstallationTokens } from "../../src/adapters/github-app/installation-tokens.js";
import { describeGitHubContract } from "./github.contract.js";

const env = process.env;
const required = ["SF_GITHUB_CONTRACT_REPO", "SF_GITHUB_CONTRACT_APP_ID", "SF_GITHUB_CONTRACT_PRIVATE_KEY_FILE", "SF_GITHUB_CONTRACT_TICKET", "SF_GITHUB_CONTRACT_COLLABORATOR", "SF_GITHUB_CONTRACT_APP_LOGIN"];
const missing = required.filter((k) => !env[k]);

if (missing.length > 0) {
  describe.skip(`GitHub contract: GitHubAppAdapter (set ${required.join(", ")} to run)`, () => {
    it("is opt-in", () => {});
  });
} else {
  // Real GitHub: each test pushes over git and makes several API calls, and the activity test waits up to
  // activityDelayMs for GitHub to list its own events. Vitest's 5 s default fails them on network time alone.
  vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });
  const repo = env.SF_GITHUB_CONTRACT_REPO!;
  const tokens = new InstallationTokens({ appId: env.SF_GITHUB_CONTRACT_APP_ID!, privateKey: () => readFile(env.SF_GITHUB_CONTRACT_PRIVATE_KEY_FILE!, "utf8") });

  describeGitHubContract("GitHubAppAdapter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "github-contract-"));
    const store = new DirectoryArtifactStore(join(dir, "artifacts"));
    const github = new GitHubAppAdapter({ tokens, repos: [repo], bundles: store });
    const work = join(dir, "work.git");
    await git(["init", "--bare", "-q", work], { cwd: dir });

    // The fixture fetches main the way the Runner's checkout would, with a read-only token of its own.
    const readToken = await tokens.mint(repo, { contents: "read" });
    const header = `Authorization: Basic ${Buffer.from(`x-access-token:${readToken}`).toString("base64")}`;
    const auth = { env: gitConfigEnv({ "http.https://github.com/.extraheader": header }), secrets: [readToken, header] };
    await git(["fetch", "-q", "--depth=1", `https://github.com/${repo}.git`, "+refs/heads/main:refs/heads/main"], { cwd: work, ...auth });
    const main = (await git(["rev-parse", "refs/heads/main"], { cwd: work })).stdout.trim();
    const mainPath = env.SF_GITHUB_CONTRACT_MAIN_FILE ?? "README.md";
    const mainContent = (await git(["show", `${main}:${mainPath}`], { cwd: work })).stdout;

    let n = 0;
    return {
      github,
      repo,
      ticket: Number(env.SF_GITHUB_CONTRACT_TICKET),
      collaborator: env.SF_GITHUB_CONTRACT_COLLABORATOR!,
      outsider: env.SF_GITHUB_CONTRACT_OUTSIDER ?? "octocat",
      appLogin: env.SF_GITHUB_CONTRACT_APP_LOGIN!,
      mainFile: { path: mainPath, content: mainContent },
      activityDelayMs: 120_000,
      async commit({ parent, files, message }) {
        const base = parent === "main" ? main : parent;
        const head = await commitFiles({ cwd: work, parent: base, files, message, ident: { name: "software-factory contract", email: "contract@invalid" } });
        const key = runKey(`contract-${++n}`, "commits.bundle");
        const out = join(dir, `${n}.bundle`);
        await createBundle({ cwd: work, head, base, outPath: out });
        await store.put(key, await readFile(out));
        return { location: store.location(key), headSha: head, baseSha: base };
      },
      async unlabelTicket(label) {
        const token = await tokens.mint(repo, { issues: "write" });
        const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "software-factory-contract" };
        const res = await fetch(`https://api.github.com/repos/${repo}/issues/${env.SF_GITHUB_CONTRACT_TICKET}/labels/${encodeURIComponent(label)}`, { method: "DELETE", headers });
        if (!res.ok && res.status !== 404) throw new Error(`unlabel ${label}: HTTP ${res.status}`); // 404: it wasn't there
      },
      async cleanup({ branches, pr }) {
        const token = await tokens.mint(repo, { pull_requests: "write", contents: "write" });
        const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "software-factory-contract" };
        if (pr !== undefined) await fetch(`https://api.github.com/repos/${repo}/pulls/${pr}`, { method: "PATCH", headers, body: JSON.stringify({ state: "closed" }) });
        for (const branch of branches) await fetch(`https://api.github.com/repos/${repo}/git/refs/heads/${branch}`, { method: "DELETE", headers });
      },
    };
  });
}
