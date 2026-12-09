// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A minimal GitHub REST client for the load scripts, authenticated as the operator through `gh auth token`. It is
// never the factory's App: Tickets must come from a collaborator, as a real burst of work would.
import { execFileSync } from "node:child_process";
import { parseTargetRepoList } from "../../src/core/target-repos.js";

const API = "https://api.github.com";

export interface GitHub {
  request<T = unknown>(method: string, path: string, body?: unknown, allowStatus?: readonly number[]): Promise<{ status: number; data: T }>;
  /** Every page of a list endpoint, following `Link: rel="next"`. */
  pages<T>(path: string): Promise<T[]>;
}

export function gitHub(): GitHub {
  const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  if (!token) throw new Error("no GitHub token: run `gh auth login`");
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "software-factory-load" };

  async function send(method: string, url: string, body?: unknown): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { method, headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      // GitHub's secondary rate limits: wait as told, a few times, rather than fail the whole run.
      const retryAfter = Number(res.headers.get("retry-after"));
      if ((res.status === 403 || res.status === 429) && Number.isFinite(retryAfter) && retryAfter > 0 && attempt < 5) {
        console.error(`GitHub asked us to wait ${retryAfter} s (${method} ${new URL(url).pathname})`);
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        continue;
      }
      return res;
    }
  }

  return {
    async request<T>(method: string, path: string, body?: unknown, allowStatus: readonly number[] = []) {
      const res = await send(method, `${API}${path}`, body);
      const text = await res.text();
      if (!res.ok && !allowStatus.includes(res.status)) throw new Error(`GitHub ${method} ${path} failed with ${res.status}: ${text.slice(0, 300)}`);
      return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
    },
    async pages<T>(path: string) {
      const all: T[] = [];
      let url: string | undefined = `${API}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
      while (url) {
        const res = await send("GET", url);
        if (!res.ok) throw new Error(`GitHub GET ${path} failed with ${res.status}: ${(await res.text()).slice(0, 300)}`);
        all.push(...((await res.json()) as T[]));
        url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
      }
      return all;
    },
  };
}

/** Parses `--name value` and `--flag` arguments. */
export function args(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out.set(a.slice(2), "true");
    } else {
      out.set(a.slice(2), next);
      i++;
    }
  }
  return out;
}

export function required(opts: Map<string, string>, name: string): string {
  const v = opts.get(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}

/** The label that marks one load run's Tickets. */
export function loadLabel(runId: string): string {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(runId)) throw new Error(`run ID ${JSON.stringify(runId)} must be 1 to 40 letters, digits, dots, dashes or underscores`);
  return `load:${runId}`;
}

/** `--repo`: one `owner/name`, or several joined by commas, as the stack's `TargetRepo` parameter takes them (#40). */
export function checkRepos(value: string): readonly string[] {
  try {
    return parseTargetRepoList(value);
  } catch (err) {
    throw new Error(`--repo must be owner/name, or several joined by commas: ${(err as Error).message}`);
  }
}

/**
 * Deals items to repos round robin, in order: the first to the first repo, the second to the second, and so on. Each
 * repo's count differs from another's by at most one, and a burst reaches every repo from its start.
 */
export function dealToRepos<T>(items: readonly T[], repos: readonly string[]): { readonly repo: string; readonly item: T }[] {
  if (repos.length === 0) throw new Error("no repos to deal to");
  return items.map((item, i) => ({ repo: repos[i % repos.length]!, item }));
}
