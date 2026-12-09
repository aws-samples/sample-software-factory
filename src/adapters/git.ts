// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A thin wrapper over the git binary, used outside the Runner (pushing bundles) and by the stub Runner.
import { spawn } from "node:child_process";

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitOptions {
  readonly cwd: string;
  /** Extra environment for this one git process only (never the Lambda's configured environment). */
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string | Uint8Array;
  /** Values that must never appear in output or errors (tokens, auth headers). */
  readonly secrets?: readonly string[];
  /** Return a non-zero exit instead of throwing. */
  readonly allowFailure?: boolean;
}

/** A minimal, isolated environment: no system or global git config, no prompts, HOME in the working directory. */
function baseEnv(cwd: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: cwd,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    LC_ALL: "C",
  };
}

export function redact(text: string, secrets: readonly string[] = []): string {
  return secrets.filter((s) => s.length > 0).reduce((t, s) => t.split(s).join("[redacted]"), text);
}

export function git(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, { cwd: options.cwd, env: { ...baseEnv(options.cwd), ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      const secrets = options.secrets ?? [];
      const result = { code: code ?? 1, stdout: redact(Buffer.concat(out).toString("utf8"), secrets), stderr: redact(Buffer.concat(err).toString("utf8"), secrets) };
      if (result.code !== 0 && !options.allowFailure) {
        const command = args.filter((a) => !secrets.some((s) => s && a.includes(s))).join(" ");
        reject(new Error(`git ${command} failed (${result.code}): ${result.stderr.trim()}`));
      } else resolvePromise(result);
    });
    child.stdin.on("error", () => {}); // git may exit without reading stdin; its exit code tells us what happened
    child.stdin.end(options.input ?? "");
  });
}

/** Git's per-process config through the environment (GIT_CONFIG_COUNT/KEY/VALUE), scoped to one git call. */
export function gitConfigEnv(entries: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  Object.entries(entries).forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(Object.keys(entries).length);
  return env;
}

export interface Ident {
  readonly name: string;
  readonly email: string;
}

/**
 * Writes one commit into the repo at `cwd` (bare is fine) that sets `files` on top of `parent`'s tree (or `tree`, for
 * a merge whose tree was computed separately), with `mergeParents` after `parent`.
 * Uses plumbing only, so no checkout or worktree is needed. Returns the commit SHA.
 */
export async function commitFiles(req: {
  cwd: string;
  parent?: string;
  mergeParents?: readonly string[];
  tree?: string;
  files: Readonly<Record<string, string>>;
  message: string;
  ident: Ident;
  date?: Date;
}): Promise<string> {
  const index = { GIT_INDEX_FILE: `${req.cwd}/.factory-index` };
  const base = req.tree ?? req.parent;
  await git(base ? ["read-tree", base] : ["read-tree", "--empty"], { cwd: req.cwd, env: index });
  for (const [path, content] of Object.entries(req.files)) {
    const blob = (await git(["hash-object", "-w", "--stdin"], { cwd: req.cwd, input: content })).stdout.trim();
    await git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { cwd: req.cwd, env: index });
  }
  const tree = (await git(["write-tree"], { cwd: req.cwd, env: index })).stdout.trim();
  const when = `${Math.floor((req.date ?? new Date()).getTime() / 1000)} +0000`;
  const ident = {
    GIT_AUTHOR_NAME: req.ident.name,
    GIT_AUTHOR_EMAIL: req.ident.email,
    GIT_AUTHOR_DATE: when,
    GIT_COMMITTER_NAME: req.ident.name,
    GIT_COMMITTER_EMAIL: req.ident.email,
    GIT_COMMITTER_DATE: when,
  };
  const parents = [...(req.parent ? [req.parent] : []), ...(req.mergeParents ?? [])];
  const args = ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"];
  return (await git(args, { cwd: req.cwd, env: ident, input: req.message })).stdout.trim();
}

/**
 * Writes a git bundle holding `head` and the commits since `base` and every `excludes` commit (its prerequisites) to
 * `outPath`. A merge of main excludes main's tip, which the target repo already has.
 */
export async function createBundle(req: { cwd: string; head: string; base?: string; excludes?: readonly string[]; outPath: string }): Promise<void> {
  await git(["update-ref", "refs/heads/factory-run", req.head], { cwd: req.cwd });
  const excluded = [...(req.base ? [req.base] : []), ...(req.excludes ?? [])].map((c) => `^${c}`);
  await git(["bundle", "create", "-q", req.outPath, "refs/heads/factory-run", ...excluded], { cwd: req.cwd });
}

/** The prerequisite commits a v2 or v3 git bundle's header lists: commits the receiver must already have. */
export function bundlePrerequisites(bytes: Uint8Array): string[] {
  const end = Buffer.from(bytes).indexOf("\n\n");
  const header = Buffer.from(bytes.subarray(0, end < 0 ? Math.min(bytes.length, 64 * 1024) : end)).toString("latin1");
  const [signature, ...lines] = header.split("\n");
  if (!/^# v[23] git bundle$/.test(signature ?? "")) throw new Error("not a git bundle");
  return lines.filter((l) => l.startsWith("-")).map((l) => l.slice(1).split(" ")[0]!);
}

/** The refs a v2 or v3 git bundle's header lists, as [sha, ref] pairs. */
export function bundleHeads(bytes: Uint8Array): [sha: string, ref: string][] {
  const end = Buffer.from(bytes).indexOf("\n\n");
  if (end < 0) throw new Error("not a git bundle");
  const [signature, ...lines] = Buffer.from(bytes.subarray(0, end)).toString("latin1").split("\n");
  if (!/^# v[23] git bundle$/.test(signature ?? "")) throw new Error("not a git bundle");
  return lines.filter((l) => /^[0-9a-f]{40} /.test(l)).map((l) => [l.slice(0, 40), l.slice(41)] as [string, string]);
}
