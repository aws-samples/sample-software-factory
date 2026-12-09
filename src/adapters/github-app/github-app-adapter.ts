// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The GitHub port on a GitHub App. Every port call is one step: it uses an installation token scoped to the Target
// repo and to only the permissions that call needs. InstallationTokens reuses one token per repo and permission set
// until shortly before it expires (#26), and a token GitHub refuses with a 401 is dropped and replaced once. Tokens
// never leave this module and InstallationTokens: they are not returned, logged, or stored in the environment.
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "../artifacts.js";
import { bundlePrerequisites, git, gitConfigEnv } from "../git.js";
import type { BaseMergeResult, Bundle, ChangedFile, ChangedFiles, CheckConclusion, CheckRunReport, CommitComparison, CommitStatus, ActivityListing, GitHubEvent, GitHubPort, PullRequest, PushResult, ReviewVerdict, TicketContent, TicketRef } from "../../core/ports.js";
import { GITHUB_CALL_EVENT, rateLimitHeaders, type GitHubCall } from "./github-calls.js";
import { GITHUB_API_URL, GitHubApiError, GitHubRateLimitedError, GitHubTransientError, errorDetail, fetchAnswer, isServerError, rateLimitedUntil, splitRepo, type InstallationTokens, type Permissions } from "./installation-tokens.js";
import { ListingCache } from "./listing-cache.js";
import type { SeedCache } from "./seed-cache.js";

/** The permissions each step needs, and nothing more. Metadata read is implied by any installation token. */
export const STEP_PERMISSIONS = {
  listActivity: { issues: "read", pull_requests: "read" },
  hasWriteAccess: { metadata: "read" },
  pushBundle: { contents: "write" },
  findPullRequest: { pull_requests: "read" },
  openPullRequest: { pull_requests: "write" },
  commentOnTicket: { issues: "write" },
  readTicket: { issues: "read" },
  labelTicket: { issues: "write" },
  readFile: { contents: "read" },
  changedFiles: { contents: "read" },
  postCheckRun: { checks: "write" },
  labelPullRequest: { pull_requests: "write" },
  postPullRequestReview: { pull_requests: "write" },
  compareCommits: { contents: "read" },
  fastForwardBranch: { contents: "write" },
  mergeBaseIntoBranch: { contents: "write" },
  markPullRequestReady: { pull_requests: "write" },
  listCheckRuns: { checks: "read" },
  fetchSeed: { contents: "read" },
  mainTip: { contents: "read" },
} as const satisfies Record<keyof GitHubPort | "fetchSeed" | "mainTip", Permissions>;

type Step = keyof typeof STEP_PERMISSIONS;

/** The ref a seed bundle holds: the commit a Run starts from. */
export const SEED_REF = "refs/heads/factory-seed";
/** The seed's copy of main's tip, where a checkout would have it, so a Run can merge main in without a remote. */
export const SEED_MAIN_REF = "refs/remotes/origin/main";
/** More prerequisites than any Run's bundle needs (its branch tip, and main's tip for a merge). */
const MAX_PREREQUISITES = 8;

/** A Run's starting point, fetched outside the Runner so the Runner needs no GitHub credential (#3 review, finding 9). */
export interface Seed {
  /**
   * A git bundle holding SEED_REF and SEED_MAIN_REF: their full history, or with `since` the commits that aren't in it
   * (a ref already in `since`'s history is left out). Empty when `since` already holds both.
   */
  readonly bytes: Uint8Array;
  /** The commit SEED_REF points at: the branch tip, or main's tip for a new branch. */
  readonly baseSha: string;
  /** The commit SEED_MAIN_REF points at: main's tip when the seed was fetched. */
  readonly mainSha: string;
}

export interface SeedSource {
  /** `since`: a commit the Runner already has (its snapshot's), so the seed can be a delta against it. */
  fetchSeed(req: { repo: string; branch: string; since?: string }): Promise<Seed>;
}

export interface GitHubAppAdapterOptions {
  readonly tokens: InstallationTokens;
  /** The Target repos this adapter may act on ("owner/name"). Calls for any other repo are refused. */
  readonly repos: readonly string[];
  /** Where Runner bundles are read from. Only locations this store produced are accepted. */
  readonly bundles: ArtifactStore;
  readonly apiUrl?: string;
  readonly fetch?: typeof fetch;
  /** The git remote for a repo. Defaults to GitHub over HTTPS. */
  readonly gitUrl?: (repo: string) => string;
  /** Told about every request made to GitHub, with no bodies or tokens (#19). The core Lambda logs them. */
  readonly onCall?: (call: GitHubCall) => void;
  /**
   * The last answer to each activity-listing page, for conditional polling (#35). The core Lambda keeps one per
   * instance, as it does InstallationTokens. Defaults to one for this adapter.
   */
  readonly listings?: ListingCache;
  /**
   * Bare repos kept between seed fetches, so a seed fetch pulls only what is new (#42). The core Lambda keeps one per
   * instance. Without one, every seed fetch pulls the repo's full history.
   */
  readonly seedCache?: SeedCache;
}

/**
 * Git auth for one installation token. The token reaches git only through one process's config, never the Lambda's
 * environment, and is listed as a secret so it is redacted from output and errors.
 */
function gitAuth(remote: string, token: string): { env: Record<string, string>; secrets: string[] } {
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const env = remote.startsWith("https://") ? gitConfigEnv({ [`http.${new URL(remote).origin}/.extraheader`]: header }) : {};
  return { env, secrets: [token, header] };
}

/** The most pages one read of a listing follows: a longer window is a backlog, read oldest part first (#44). */
const MAX_PAGES = 10;
/** How deep a seek into a newest-first listing probes before it gives up: about a million items. */
const MAX_SEEK_PAGE = 10_240;
/** Pages a seek leaves spare, for activity during its probes that pushes the window's start further down. */
const SEEK_SLACK_PAGES = 2;

/** `path` at page `n`, for listings paged by number. */
function atPage(path: string, n: number): string {
  return `${path}${path.includes("?") ? "&" : "?"}page=${n}`;
}

/** What `pages` read of a listing. `more`: it stopped at its page limit with pages left. */
interface ListingPages<T> {
  readonly items: T[];
  readonly first: readonly T[];
  readonly more: boolean;
}

/** The listing helper `#window` reads through. */
interface Pager {
  pages<T>(path: string, slim: (raw: unknown) => T, done: (page: readonly T[]) => boolean, maxPages?: number): Promise<ListingPages<T>>;
}
const SHA = /^[0-9a-f]{40}$/;
const COMMIT_STATUSES: readonly CommitStatus[] = ["ahead", "identical", "behind", "diverged"];

function checkBranch(branch: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..")) throw new Error(`invalid branch ${JSON.stringify(branch)}`);
}
const CHECK_SUMMARY_LIMIT = 60_000;

export class GitHubAppAdapter implements GitHubPort, SeedSource {
  readonly #tokens: InstallationTokens;
  readonly #repos: ReadonlySet<string>;
  readonly #bundles: ArtifactStore;
  readonly #apiUrl: string;
  readonly #fetch: typeof fetch;
  readonly #gitUrl: (repo: string) => string;
  readonly #onCall: (call: GitHubCall) => void;
  readonly #listings: ListingCache;
  readonly #seedCache: SeedCache | undefined;

  constructor(options: GitHubAppAdapterOptions) {
    for (const repo of options.repos) splitRepo(repo);
    this.#tokens = options.tokens;
    this.#repos = new Set(options.repos);
    this.#bundles = options.bundles;
    this.#apiUrl = options.apiUrl ?? GITHUB_API_URL;
    this.#fetch = options.fetch ?? fetch;
    this.#gitUrl = options.gitUrl ?? ((repo) => `https://github.com/${repo}.git`);
    this.#onCall = options.onCall ?? (() => {});
    this.#listings = options.listings ?? new ListingCache();
    this.#seedCache = options.seedCache;
  }

  /** Reports one request. A failing listener never fails the step. */
  #report(call: Omit<GitHubCall, "event">): void {
    try {
      this.#onCall({ event: GITHUB_CALL_EVENT, ...call });
    } catch {
      // reporting is best effort
    }
  }

  /** `step`'s token, cached or newly minted. Its token requests (#25) go to the same listener as the step's own. */
  #mint(repo: string, step: Step): Promise<string> {
    return this.#tokens.mint(repo, STEP_PERMISSIONS[step], { forStep: step, onCall: this.#onCall });
  }

  /**
   * Runs a git step with its token. If git says GitHub refused the token (a cached token revoked, say), the token is
   * dropped and the step run once more with a fresh one. Both git steps are safe to repeat: a push that went through
   * is found by its ls-remote, and a seed fetch only reads. If git couldn't reach GitHub, the step throws a
   * GitHubTransientError, for the Run workflow to retry (#31).
   */
  async #withGitToken<T>(repo: string, step: "pushBundle" | "fetchSeed", body: (token: string) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.#mint(repo, step);
      try {
        return await body(token);
      } catch (err) {
        if (!(err instanceof Error) || !isGitAuthFailure(err.message)) throw gitTransient(err, repo) ?? err;
        await this.#tokens.invalidate(repo, STEP_PERMISSIONS[step], token);
        if (attempt > 0) throw err;
      }
    }
  }

  /** Runs one git command against GitHub (not a local one) and reports it. Only a push writes. */
  async #gitCall<R extends { code: number }>(repo: string, step: Step, command: "ls-remote" | "fetch" | "push", path: string, run: () => Promise<R>): Promise<R> {
    const started = Date.now();
    let code = -1;
    try {
      const result = await run();
      code = result.code;
      return result;
    } finally {
      this.#report({ step, repo, method: `git ${command}`, path, status: code, write: command === "push", durationMs: Date.now() - started });
    }
  }

  /**
   * Three listings per repo, each newest first by creation and with no `since`, so a listing's URLs are the same from
   * poll to poll and GitHub can answer an unchanged page 304 Not Modified, which costs no primary rate limit (#35).
   * Each page is read with the ETag it last had, and a 304 yields that page's cached items: the same answer as the
   * 200, so the window, not the 304, decides what is new, and a poll that failed or stopped short (ADR-0007) rereads
   * all it missed. Paging stops at the first page that reaches past the window; since the listings are newest first,
   * anything filed while paging only pushes items down to be read again, never past the stop.
   *
   * A window longer than MAX_PAGES is a backlog (an outage, a burst), and is read oldest part first (#44, ADR-0007):
   * Tickets and comments from listings sorted oldest first, issue events by seeking deeper into their newest-first
   * listing (see `#window`). Each such listing is cut, and the answer is complete before the earliest cut of any
   * listing in any repo.
   */
  async listActivity(since: Date): Promise<ActivityListing> {
    const events: GitHubEvent[] = [];
    let cutAt: Date | undefined;
    const cut = (at: Date | undefined) => {
      if (at && (!cutAt || at < cutAt)) cutAt = at;
    };
    for (const repo of this.#repos) {
      const api = await this.#session(repo, "listActivity");
      const after = (at: string) => new Date(at).getTime() >= since.getTime();

      // Issues and PRs by creation: a Ticket's `opened` event is when it was filed.
      const issues = await this.#window(api, repo, since, slimIssue, `/issues?state=all&sort=created&direction=desc`, { oldestFirst: `/issues?state=all&sort=created&direction=asc` });
      cut(issues.cutAt);
      for (const issue of issues.items) {
        if (issue.pull_request || !issue.user || !after(issue.created_at)) continue;
        events.push({ kind: "opened", id: `issue:${issue.id}`, repo, ticket: issue.number, author: issue.user.login, at: new Date(issue.created_at), labels: [...issue.labels] });
      }

      // Issue events take no sort, direction or since, and come newest first.
      const issueEvents = await this.#window(api, repo, since, slimIssueEvent, `/issues/events`, "seek");
      cut(issueEvents.cutAt);
      for (const e of issueEvents.items) {
        if (e.event !== "labeled" || !e.label || !e.issue || e.issue.pull_request || !e.actor || !after(e.created_at)) continue;
        events.push({ kind: "labeled", id: `issue-event:${e.id}`, repo, ticket: e.issue.number, label: e.label.name, actor: e.actor.login, at: new Date(e.created_at) });
      }

      const heads = new Map<number, string | undefined>();
      const comments = await this.#window(api, repo, since, slimIssueComment, `/issues/comments?sort=created&direction=desc`, { oldestFirst: `/issues/comments?sort=created&direction=asc` });
      cut(comments.cutAt);
      for (const c of comments.items) {
        // A cut listing's last few items may be past the earliest cut; the next poll reads them again.
        if (cutAt && new Date(c.created_at) >= cutAt) continue;
        if (!c.user || !after(c.created_at)) continue;
        const number = Number(c.issue_url.split("/").pop());
        if (!c.html_url.includes("/pull/")) {
          events.push({ kind: "commented", id: `comment:${c.id}`, repo, ticket: number, actor: c.user.login, at: new Date(c.created_at) });
          continue;
        }
        if (!heads.has(number)) {
          const pr = await api.json<PullRequestItem>("GET", `/pulls/${number}`);
          // Only branches in the Target repo itself can be factory branches; a fork's branch name proves nothing.
          heads.set(number, pr.head.repo?.full_name === repo ? pr.head.ref : undefined);
        }
        const head = heads.get(number);
        if (head !== undefined) events.push({ kind: "pr-commented", id: `comment:${c.id}`, repo, pr: number, head, actor: c.user.login, body: c.body ?? "", at: new Date(c.created_at) });
      }
    }
    return cutAt ? { events, cutAt } : { events };
  }

  /**
   * One listing's items in the window from `since`. Every poll reads `newest` (newest first) from page 1 until a page
   * reaches past the window, so its URLs stay stable for ETags (#35). When the window is longer than MAX_PAGES, that
   * read is set aside and the window's oldest part read instead, with the time it is complete up to (#44):
   *
   * - `oldestFirst`: the same listing sorted oldest first, from `since`. GitHub's `since` filters on last update, so
   *   this holds every item created in the window, plus older items updated in it, which are skipped. Items created
   *   meanwhile go on the end, so paging forward misses none. Complete before the last item read.
   * - `"seek"`, for a listing with no sort or `since`: probe `page=N` (doubling, then halving) for the first page that
   *   reaches past the window, then page forward, by next links, from a few pages before it. Complete before the
   *   newest item on the first page read: when that page was read, everything older was on it or after it, and
   *   activity meanwhile only pushes items down to be read twice. A wrong probe can't lose events, only cost pages:
   *   if paging forward still doesn't reach past the window, it fails, as a listing over the limit did before.
   */
  async #window<T extends { created_at: string }>(
    api: Pager,
    repo: string,
    since: Date,
    slim: (raw: unknown) => T,
    newest: string,
    backlog: { oldestFirst: string } | "seek",
  ): Promise<{ items: readonly T[]; cutAt?: Date }> {
    const pastWindow = (page: readonly T[]) => page.some((item) => Date.parse(item.created_at) < since.getTime());
    const all = await api.pages(newest, slim, pastWindow);
    if (!all.more) return { items: all.items };
    const endpoint = newest.split("?")[0]!;
    const atLeastSince = (at: number) => new Date(Math.max(at, since.getTime()));

    if (backlog !== "seek") {
      // GitHub's `since` is "updated after", to the second: start a second early so nothing created at `since` is left out.
      const from = new Date(Math.floor(since.getTime() / 1000) * 1000 - 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const read = await api.pages(`${backlog.oldestFirst}&since=${from}`, slim, () => false);
      if (!read.more) return { items: read.items };
      const last = read.items.at(-1);
      return { items: read.items, cutAt: atLeastSince(last ? Date.parse(last.created_at) : -Infinity) };
    }

    const reaches = async (n: number) => {
      const { items } = await api.pages(atPage(newest, n), slim, () => true, 1);
      return items.length === 0 || pastWindow(items);
    };
    let inWindow = MAX_PAGES; // pages 1 to MAX_PAGES were just read, all in the window
    let past: number | undefined;
    for (let n = 2 * MAX_PAGES; past === undefined; n *= 2) {
      if (n > MAX_SEEK_PAGE) throw new Error(`${endpoint} for ${repo} has more than ${MAX_SEEK_PAGE} pages in the window`);
      if (await reaches(n)) past = n;
      else inWindow = n;
    }
    while (past - inWindow > 1) {
      const mid = Math.floor((inWindow + past) / 2);
      if (await reaches(mid)) past = mid;
      else inWindow = mid;
    }
    // A few pages short of MAX_PAGES, so activity during the probes, which pushes the window's end down, still fits.
    const start = Math.max(1, past - (MAX_PAGES - SEEK_SLACK_PAGES) + 1);
    const read = await api.pages(atPage(newest, start), slim, pastWindow);
    if (read.more) throw new Error(`${endpoint} for ${repo} has more than ${MAX_PAGES} pages from page ${start} to the window's start`);
    if (start === 1) return { items: read.items };
    const newestRead = Math.max(...read.first.map((item) => Date.parse(item.created_at)));
    return { items: read.items, cutAt: atLeastSince(newestRead) };
  }

  async hasWriteAccess(req: { repo: string; user: string }): Promise<boolean> {
    const api = await this.#session(req.repo, "hasWriteAccess");
    const body = await api.json<{ permission?: string }>("GET", `/collaborators/${encodeURIComponent(req.user)}/permission`, undefined, [404]);
    return body?.permission === "admin" || body?.permission === "write";
  }

  async pushBundle(req: { repo: string; branch: string; bundle: Bundle; fastForwardOnly: true }): Promise<PushResult> {
    this.#check(req.repo);
    checkBranch(req.branch);
    const bytes = await this.#bundles.readLocation(req.bundle.location);
    return this.#withGitToken(req.repo, "pushBundle", (token) => this.#pushBundleWith(req, bytes, token));
  }

  async #pushBundleWith(req: { repo: string; branch: string; bundle: Bundle }, bytes: Uint8Array, token: string): Promise<PushResult> {
    const step: Step = "pushBundle";
    const remote = this.#gitUrl(req.repo);
    const { env, secrets } = gitAuth(remote, token);
    const dir = await mkdtemp(join(tmpdir(), "factory-push-"));
    try {
      const run = (args: string[], allowFailure = false) => git(args, { cwd: dir, env, secrets, allowFailure });
      await run(["init", "--bare", "-q", "."]);
      const ref = `refs/heads/${req.branch}`;

      const current = (await this.#gitCall(req.repo, step, "ls-remote", ref, () => run(["ls-remote", remote, ref]))).stdout.split(/\s+/)[0] || undefined;
      if (current === req.bundle.headSha) return { accepted: true }; // already there: a repeated push

      // The bundle's prerequisites (the branch tip, and main's tip for a merge of main) must be here to unbundle it.
      const prerequisites = new Set([...(req.bundle.baseSha ? [req.bundle.baseSha] : []), ...bundlePrerequisites(bytes)]);
      if (prerequisites.size > MAX_PREREQUISITES || [...prerequisites].some((c) => !SHA.test(c))) throw new Error(`bundle for ${req.branch} has unexpected prerequisites`);
      for (const commit of prerequisites) await this.#gitCall(req.repo, step, "fetch", commit, () => run(["fetch", "-q", "--depth=1", "--no-tags", remote, commit]));
      const bundlePath = join(dir, "run.bundle");
      await writeFile(bundlePath, bytes);
      await run(["fetch", "-q", "--no-tags", bundlePath, "+refs/*:refs/bundle/*"]);
      await run(["cat-file", "-e", `${req.bundle.headSha}^{commit}`]); // the bundle holds the commit it claims

      // No --force, ever: GitHub rejects anything that isn't a fast-forward of the branch.
      const push = await this.#gitCall(req.repo, step, "push", ref, () => run(["push", "--porcelain", remote, `${req.bundle.headSha}:${ref}`], true));
      if (push.code === 0) return { accepted: true };
      const output = `${push.stdout}\n${push.stderr}`;
      if (isGitAuthFailure(output)) throw new Error(`git push to ${req.repo} failed (${push.code}): ${push.stderr.trim()}`);
      // Not a refusal: GitHub never answered, so a human has nothing to fix. A retry's ls-remote finds a push that landed.
      if (isGitNetworkFailure(output)) throw new GitHubTransientError(0, "git push", req.repo, lastLine(push.stderr));
      if (/\[rejected\]|non-fast-forward|fetch first/.test(output)) return { accepted: false, reason: "non-fast-forward" };
      const line = output.split("\n").find((l) => l.startsWith("!") || l.includes("error")) ?? `git push exited ${push.code}`;
      return { accepted: false, reason: line.trim().slice(0, 300) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Fetches the commit a Run starts from with a read-only token and returns it as a bundle, so a private Target repo
   * reaches the Runner without any GitHub credential. Bundles can't be cut from a shallow clone, so the bundle carries
   * the branch's full history, unless `since` names a commit the Runner's snapshot already holds: then it is a delta
   * against that commit. It also carries main's tip as SEED_MAIN_REF, so a rework Run can bring the branch up to date
   * with main without any remote. With a SeedCache the fetch into its kept repo pulls only what is new; the bundle is
   * the same either way.
   */
  async fetchSeed(req: { repo: string; branch: string; since?: string }): Promise<Seed> {
    this.#check(req.repo);
    checkBranch(req.branch);
    return this.#withGitToken(req.repo, "fetchSeed", (token) => this.#fetchSeedWith(req, token));
  }

  /**
   * Without a SeedCache, every seed is fetched into a new directory: the repo's full history each time. With one, into
   * the repo's kept bare repo, so the fetch pulls only what is new. A kept repo that fails for any reason but GitHub
   * refusing the token or being unreachable is wiped and fetched once more from nothing, so a damaged cache (a fetch
   * killed by the Lambda's timeout, say) costs a full fetch, never a wrong seed.
   */
  async #fetchSeedWith(req: { repo: string; branch: string; since?: string }, token: string): Promise<Seed> {
    const cache = this.#seedCache;
    if (!cache) {
      const dir = await mkdtemp(join(tmpdir(), "factory-seed-"));
      try {
        return await this.#seedIn(dir, req, token);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    return cache.use(req.repo, async (dir) => {
      const kept = await exists(join(dir, "HEAD"));
      try {
        return await this.#seedIn(dir, req, token, cache.maxPacks);
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        if (isGitAuthFailure(message) || isGitNetworkFailure(message)) throw err; // the repo is fine
        await emptyDir(dir);
        if (!kept) throw err;
        await cache.evictOthers(req.repo); // room for a full fetch, in case /tmp filled up
        return this.#seedIn(dir, req, token, cache.maxPacks);
      }
    });
  }

  /** One seed fetch in `dir`, a bare repo or an empty directory. baseSha and mainSha are what this fetch wrote. */
  async #seedIn(dir: string, req: { repo: string; branch: string; since?: string }, token: string, maxPacks?: number): Promise<Seed> {
    const step: Step = "fetchSeed";
    const remote = this.#gitUrl(req.repo);
    const { env, secrets } = gitAuth(remote, token);
    const run = (args: string[], allowFailure = false) => git(args, { cwd: dir, env, secrets, allowFailure });
    if (!(await exists(join(dir, "HEAD")))) await run(["init", "--bare", "-q", "."]);
    const refs = (await this.#gitCall(req.repo, step, "ls-remote", `refs/heads/${req.branch}`, () => run(["ls-remote", remote, `refs/heads/${req.branch}`, "refs/heads/main"]))).stdout;
    const has = (ref: string) => refs.split("\n").some((line) => line.split("\t")[1] === ref);
    const source = has(`refs/heads/${req.branch}`) ? `refs/heads/${req.branch}` : has("refs/heads/main") ? "refs/heads/main" : undefined;
    if (!source) throw new Error(`${req.repo} has neither ${req.branch} nor main`);
    if (!has("refs/heads/main")) throw new Error(`${req.repo} has no main`);
    // A kept repo's refs stay in place: they are the commits it tells GitHub it has, so only newer ones are sent. The
    // fetch force-updates both or fails, so the tips read back below are always this fetch's.
    // Every fetch keeps its pack (no loose objects) and git never starts its own gc: a kept repo is compacted below.
    const fetch = ["-c", "fetch.unpackLimit=1", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "-q", "--no-tags", remote, `+${source}:${SEED_REF}`, `+refs/heads/main:${SEED_MAIN_REF}`];
    await this.#gitCall(req.repo, step, "fetch", source, () => run(fetch));
    const [baseSha, mainSha] = (await run(["rev-parse", SEED_REF, SEED_MAIN_REF])).stdout.trim().split("\n") as [string, string];
    if (maxPacks !== undefined && (await packCount(dir)) > maxPacks) await run(["repack", "-q", "-d", "--geometric=2"]);
    // A snapshot commit that neither tip reaches (main was rewritten, say) can't be a delta base: send everything.
    // A new directory holds only what the tips reach, and a kept one may hold old commits, so reachability decides.
    const reaches = async (from: string, sha: string) => (await run(["merge-base", "--is-ancestor", sha, from], true)).code === 0;
    const known = req.since !== undefined && SHA.test(req.since) && (await run(["cat-file", "-e", `${req.since}^{commit}`], true)).code === 0;
    const since = known && ((await reaches(baseSha, req.since!)) || (await reaches(mainSha, req.since!))) ? req.since : undefined;
    if (since !== undefined && (await reaches(since, baseSha)) && (await reaches(since, mainSha))) return { bytes: new Uint8Array(), baseSha, mainSha };
    const out = join(dir, "seed.bundle");
    try {
      await run(["bundle", "create", "-q", out, SEED_REF, SEED_MAIN_REF, ...(since ? [`^${since}`] : [])]);
      return { bytes: await readFile(out), baseSha, mainSha };
    } finally {
      await rm(out, { force: true });
    }
  }

  async findPullRequest(req: { repo: string; head: string }): Promise<PullRequest | undefined> {
    const api = await this.#session(req.repo, "findPullRequest");
    const { owner } = splitRepo(req.repo);
    const prs = await api.json<PullRequestItem[]>("GET", `/pulls?state=open&head=${encodeURIComponent(`${owner}:${req.head}`)}`);
    const pr = prs[0];
    return pr && { number: pr.number, url: pr.html_url };
  }

  async openPullRequest(req: { repo: string; head: string; base: string; title: string; body: string; draft: boolean }): Promise<PullRequest> {
    const api = await this.#session(req.repo, "openPullRequest");
    const pr = await api.json<PullRequestItem>("POST", `/pulls`, { title: req.title, head: req.head, base: req.base, body: req.body, draft: req.draft });
    return { number: pr.number, url: pr.html_url };
  }

  async commentOnTicket(req: TicketRef & { body: string }): Promise<void> {
    const api = await this.#session(req.repo, "commentOnTicket");
    await api.json("POST", `/issues/${req.ticket}/comments`, { body: req.body });
  }

  async labelTicket(req: TicketRef & { label: string }): Promise<void> {
    const api = await this.#session(req.repo, "labelTicket");
    await api.json("POST", `/issues/${req.ticket}/labels`, { labels: [req.label] });
  }

  async readTicket(req: TicketRef): Promise<TicketContent | undefined> {
    const api = await this.#session(req.repo, "readTicket");
    const issue = await api.json<{ title?: string; body?: string | null; pull_request?: unknown }>("GET", `/issues/${req.ticket}`, undefined, [404, 410]);
    if (!issue || issue.pull_request) return undefined;
    return { title: String(issue.title ?? ""), body: issue.body ?? "" };
  }

  async readFile(req: { repo: string; ref: string; path: string }): Promise<string | undefined> {
    const api = await this.#session(req.repo, "readFile");
    const path = req.path.split("/").map(encodeURIComponent).join("/");
    return api.text(`/contents/${path}?ref=${encodeURIComponent(req.ref)}`, "application/vnd.github.raw+json");
  }

  /**
   * The files the head changes relative to its merge base with `base` (GitHub's three-dot compare). GitHub lists at
   * most 300, so a list that long is reported as incomplete, and it omits the patch of a binary or very large file.
   */
  async changedFiles(req: { repo: string; base: string; head: string }): Promise<ChangedFiles> {
    const api = await this.#session(req.repo, "changedFiles");
    const cmp = await api.json<{ files?: CompareFile[] }>("GET", `/compare/${encodeURIComponent(req.base)}...${encodeURIComponent(req.head)}`);
    const files = (cmp.files ?? []).map(toChangedFile).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { files, complete: files.length < COMPARE_FILE_LIMIT };
  }

  async postCheckRun(req: { repo: string; headSha: string; name: string; conclusion: CheckConclusion; summary: string }): Promise<void> {
    const api = await this.#session(req.repo, "postCheckRun");
    await api.json("POST", `/check-runs`, {
      name: req.name,
      head_sha: req.headSha,
      status: "completed",
      conclusion: req.conclusion,
      output: { title: req.name, summary: req.summary.slice(0, CHECK_SUMMARY_LIMIT) },
    });
  }

  async labelPullRequest(req: { repo: string; number: number; label: string }): Promise<void> {
    const api = await this.#session(req.repo, "labelPullRequest");
    await api.json("POST", `/issues/${req.number}/labels`, { labels: [req.label] });
  }

  /**
   * Posts the verdict as a COMMENT review. The App authors every factory PR, and GitHub refuses APPROVE and
   * REQUEST_CHANGES reviews from a PR's author, so the verdict travels in the body (and the Ledger records it).
   */
  async postPullRequestReview(req: { repo: string; number: number; headSha: string; verdict: ReviewVerdict; body: string }): Promise<void> {
    const api = await this.#session(req.repo, "postPullRequestReview");
    const verdict = req.verdict === "pass" ? "Review verdict: pass" : "Review verdict: changes requested";
    await api.json("POST", `/pulls/${req.number}/reviews`, { commit_id: req.headSha, event: "COMMENT", body: `**${verdict}**\n\n${req.body}` });
  }

  /** GitHub's compare of `base`'s tip with `head`: its status already says whether head sits on base's tip. */
  async compareCommits(req: { repo: string; base: string; head: string }): Promise<CommitComparison> {
    const api = await this.#session(req.repo, "compareCommits");
    const cmp = await api.json<{ status?: string; base_commit?: { sha?: string } }>(
      "GET",
      `/compare/${encodeURIComponent(req.base)}...${encodeURIComponent(req.head)}?per_page=1`,
    );
    const status = cmp.status as CommitStatus;
    const baseSha = cmp.base_commit?.sha;
    if (!COMMIT_STATUSES.includes(status) || baseSha === undefined || !SHA.test(baseSha)) throw new Error(`unexpected compare of ${req.base}...${req.head} in ${req.repo}`);
    return { status, baseSha };
  }

  /** Main's current tip, for the snapshot builder to tell whether main moved. */
  async mainTip(repo: string): Promise<string> {
    const api = await this.#session(repo, "mainTip");
    const ref = await api.json<{ object?: { sha?: string } }>("GET", "/git/ref/heads/main");
    const sha = ref.object?.sha;
    if (sha === undefined || !SHA.test(sha)) throw new Error(`${repo} has no main`);
    return sha;
  }

  /**
   * One ref update with `force: false`, so GitHub itself applies it only if it is a fast-forward of the branch's tip
   * at that moment (compare-and-swap). The commit must already be in the repo, e.g. on the PR's branch.
   */
  async fastForwardBranch(req: { repo: string; branch: string; sha: string }): Promise<PushResult> {
    checkBranch(req.branch);
    if (!SHA.test(req.sha)) throw new Error(`invalid commit ${JSON.stringify(req.sha)}`);
    const api = await this.#session(req.repo, "fastForwardBranch");
    const path = `/git/refs/heads/${req.branch.split("/").map(encodeURIComponent).join("/")}`;
    const res = await api.send("PATCH", path, { sha: req.sha, force: false });
    if (res.ok) return { accepted: true };
    const detail = errorDetail(res.text);
    if (res.status === 422 && /not a fast[- ]forward/i.test(detail)) return { accepted: false, reason: "non-fast-forward" };
    if (res.status === 422 || res.status === 409 || res.status === 403) return { accepted: false, reason: `${res.status}: ${detail}`.slice(0, 300) };
    throw new GitHubApiError(res.status, "PATCH", `/repos/${req.repo}${path}`, detail);
  }

  /**
   * GitHub's merge API: a merge commit of `base` on top of `branch`, made by the App. 201 is a new commit, 204 means
   * the branch already contains `base`, 409 is a conflict (nothing written).
   */
  async mergeBaseIntoBranch(req: { repo: string; branch: string; base: string }): Promise<BaseMergeResult> {
    checkBranch(req.branch);
    checkBranch(req.base);
    const api = await this.#session(req.repo, "mergeBaseIntoBranch");
    const res = await api.send("POST", "/merges", { base: req.branch, head: req.base, commit_message: `Merge ${req.base} into ${req.branch}` });
    if (res.status === 204) return { status: "up-to-date" };
    if (res.status === 409) return { status: "conflict" };
    if (res.status !== 201) throw new GitHubApiError(res.status, "POST", `/repos/${req.repo}/merges`, errorDetail(res.text));
    const commit = JSON.parse(res.text) as { sha?: string; parents?: { sha?: string }[] };
    const parents = (commit.parents ?? []).map((p) => p.sha);
    if (commit.sha === undefined || !SHA.test(commit.sha) || parents.some((p) => p === undefined || !SHA.test(p))) {
      throw new Error(`unexpected merge of ${req.base} into ${req.branch} in ${req.repo}`);
    }
    return { status: "merged", sha: commit.sha, parents: parents as string[] };
  }

  /** REST can't take a PR out of draft; GraphQL's markPullRequestReadyForReview can. */
  async markPullRequestReady(req: { repo: string; number: number }): Promise<void> {
    const api = await this.#session(req.repo, "markPullRequestReady");
    const pr = await api.json<{ node_id: string; draft?: boolean }>("GET", `/pulls/${req.number}`);
    if (!pr.draft) return;
    await api.graphql(`mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`, { id: pr.node_id });
  }

  /**
   * GitHub's check runs for one commit, filtered to one name, the newest of each (`filter=latest`). One page of 100 is
   * plenty: GitHub keeps one latest run per name per check suite, and a commit has a suite per App that checks it. Each
   * run carries the slug of the App that posted it, which only GitHub sets (ADR-0019).
   */
  async listCheckRuns(req: { repo: string; sha: string; name: string }): Promise<readonly CheckRunReport[]> {
    if (!SHA.test(req.sha)) throw new Error(`invalid commit ${JSON.stringify(req.sha)}`);
    const api = await this.#session(req.repo, "listCheckRuns");
    const body = await api.json<{ check_runs?: RawCheckRun[] }>(
      "GET",
      `/commits/${req.sha}/check-runs?check_name=${encodeURIComponent(req.name)}&filter=latest&per_page=100`,
    );
    const reports: CheckRunReport[] = [];
    for (const r of body?.check_runs ?? []) {
      // A run GitHub names no App for can't be told from the factory's own, so it never counts.
      if (r.name !== req.name || typeof r.app?.slug !== "string") continue;
      const completed = r.status === "completed";
      reports.push({
        name: r.name,
        app: r.app.slug,
        status: completed ? "completed" : "pending",
        ...(completed && typeof r.conclusion === "string" ? { conclusion: r.conclusion } : {}),
        ...(typeof r.html_url === "string" ? { url: r.html_url } : {}),
      });
    }
    return reports;
  }

  // --- one step's API session ---

  #check(repo: string): void {
    if (!this.#repos.has(repo)) throw new Error(`${repo} is not a Target repo of this factory`);
  }

  /**
   * Gets this step's token and returns request helpers bound to the repo. The token is used only in this closure. If
   * GitHub answers 401 (a cached token revoked, say), the token is dropped and the request sent once more with a fresh
   * one: GitHub did nothing with a request it didn't authenticate, so a write is safe to resend.
   */
  async #session(repo: string, step: Step) {
    this.#check(repo);
    let token = await this.#mint(repo, step);
    let refreshed = false;
    const { owner, name } = splitRepo(repo);
    const base = `${this.#apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const apiUrl = this.#apiUrl;
    const listings = this.#listings;
    const send = async (method: string, path: string, json?: unknown, accept = "application/vnd.github+json", url?: string, extra: Record<string, string> = {}): Promise<{ res: Response; text: string }> => {
      for (;;) {
        const answer = await sendOnce(method, path, json, accept, url, extra);
        if (answer.res.status !== 401) return answer;
        await this.#tokens.invalidate(repo, STEP_PERMISSIONS[step], token);
        if (refreshed) return answer;
        refreshed = true;
        token = await this.#mint(repo, step);
      }
    };
    const sendOnce = async (method: string, path: string, json: unknown, accept: string, url: string | undefined, extra: Record<string, string>) => {
      const started = Date.now();
      const init: RequestInit = {
        method,
        headers: {
          ...extra,
          Accept: accept,
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "software-factory",
          ...(json === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      };
      const label = { method, path: url?.startsWith(`${apiUrl}/graphql`) ? "/graphql" : `/repos/${repo}${path.split("?")[0]}` };
      const { res, text } = await fetchAnswer(this.#fetch, url ?? `${base}${path}`, init, label);
      this.#report({
        step,
        repo,
        method,
        path: url?.startsWith(`${apiUrl}/graphql`) ? "/graphql" : path.split("?")[0]!,
        status: res.status,
        write: method !== "GET",
        durationMs: Date.now() - started,
        ...rateLimitHeaders(res.headers),
      });
      // A rate limit is never a step's answer (a refused fast-forward, say): it is thrown, for the paced writer to
      // push every caller back and retry (ADR-0011).
      const until = rateLimitedUntil(res.status, res.headers, text, new Date());
      if (until) throw new GitHubRateLimitedError(res.status, method, `/repos/${repo}${path.split("?")[0]}`, errorDetail(text), until);
      // Nor is a server error: it is thrown for the Run workflow to retry runFinished briefly (#31, ADR-0014).
      if (isServerError(res.status)) throw new GitHubTransientError(res.status, label.method, label.path, errorDetail(text));
      return { res, text };
    };
    const fail = (status: number, method: string, path: string, text: string) => new GitHubApiError(status, method, `/repos/${repo}${path.split("?")[0]}`, errorDetail(text));

    return {
      /** The raw response, for steps that tell GitHub's refusals apart. */
      async send(method: string, path: string, json?: unknown): Promise<{ ok: boolean; status: number; text: string }> {
        const { res, text } = await send(method, path, json);
        return { ok: res.ok, status: res.status, text };
      },
      /** A GraphQL call with the same token. GraphQL reports most failures in a 200 response's `errors`. */
      async graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
        const { res, text } = await send("POST", "", { query, variables }, undefined, `${apiUrl}/graphql`);
        if (!res.ok) throw new GitHubApiError(res.status, "POST", "/graphql", errorDetail(text));
        const body = JSON.parse(text) as { data?: unknown; errors?: { message?: string }[] };
        if (body.errors?.length) throw new GitHubApiError(res.status, "POST", "/graphql", body.errors.map((e) => e.message ?? "error").join("; ").slice(0, 300));
        return body.data;
      },
      async json<T>(method: string, path: string, json?: unknown, allowStatus: readonly number[] = []): Promise<T> {
        const { res, text } = await send(method, path, json);
        if (allowStatus.includes(res.status)) return undefined as T;
        if (!res.ok) throw fail(res.status, method, path, text);
        return (text ? JSON.parse(text) : undefined) as T;
      },
      /** Raw content, or undefined on 404. */
      async text(path: string, accept: string): Promise<string | undefined> {
        const { res, text } = await send("GET", path, undefined, accept);
        if (res.status === 404) return undefined;
        if (!res.ok) throw fail(res.status, "GET", path, text);
        return text;
      },
      /**
       * Follows `Link: rel="next"` from `path` up to `maxPages`, stopping early once `done(page)` says so. `more` says
       * the limit stopped it with pages left, so `items` is only part of the listing and must not be taken for all of
       * it (ADR-0007). `first` is the first page read.
       *
       * Each page is a conditional request (#35): it carries the ETag that page's URL last had, and a 304 yields the
       * items and next link cached from that 200. Items are cached as `slim` cuts them down, and returned so either way.
       */
      async pages<T>(path: string, slim: (raw: unknown) => T, done: (page: readonly T[]) => boolean, maxPages = MAX_PAGES): Promise<ListingPages<T>> {
        const items: T[] = [];
        let first: readonly T[] | undefined;
        const endpoint = path.split("?")[0]!;
        let url: string | undefined = `${base}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
        for (let i = 0; url && i < maxPages; i++) {
          const cached = listings.get(url);
          const { res, text }: { res: Response; text: string } = await send("GET", path, undefined, undefined, url, cached ? { "If-None-Match": cached.etag } : {});
          let page: T[];
          let next: string | undefined;
          if (res.status === 304 && cached) {
            page = cached.items as T[];
            next = cached.next;
          } else {
            if (!res.ok) throw fail(res.status, "GET", path, text);
            page = (JSON.parse(text) as unknown[]).map(slim);
            next = nextLink(res.headers.get("link"));
            const etag = res.headers.get("etag");
            if (etag) listings.set(url, { etag, items: page, ...(next === undefined ? {} : { next }) });
            else listings.delete(url);
          }
          first ??= page;
          items.push(...page);
          if (done(page)) return { items, first, more: false };
          url = next === undefined ? undefined : `${base}${endpoint}${nextPageQuery(next, apiUrl, endpoint, repo)}`;
        }
        return { items, first: first ?? [], more: url !== undefined };
      },
    };
  }
}

/**
 * The query (cursor and page) of GitHub's next-page link. GitHub names the repo by ID in these links
 * (`/repositories/<id>/issues?...`), so the next request stays on this repo's own URL and takes only the query: a link
 * can't move the token to another repo or host. Found by the #19 load test, where every poll with over 100 items failed.
 */
export function nextPageQuery(next: string, apiUrl: string, endpoint: string, repo: string): string {
  const url = new URL(next);
  if (url.origin !== new URL(apiUrl).origin || !url.pathname.endsWith(endpoint)) throw new Error(`unexpected pagination link for ${repo}`);
  return url.search;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Deletes everything in `dir`, keeping the directory. */
async function emptyDir(dir: string): Promise<void> {
  for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true, force: true });
}

/** The pack files in a bare repo. */
async function packCount(dir: string): Promise<number> {
  const names = await readdir(join(dir, "objects", "pack")).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".pack")).length;
}

/** Whether git's output says GitHub refused its credentials, as opposed to any other failure. */
export function isGitAuthFailure(output: string): boolean {
  return /Authentication failed|could not read Username|Invalid username or (token|password)|returned error: 401\b/i.test(output);
}

/**
 * Whether git's output says it couldn't reach GitHub, or GitHub failed on its side (a 5xx): no DNS answer, no
 * connection, a reset or timeout, a transfer cut off. A refusal (a rejected push, a 403) is not one.
 */
export function isGitNetworkFailure(output: string): boolean {
  return /Could not resolve host|Failed to connect|Couldn't connect to server|Connection (reset|refused|timed out)|Operation timed out|Recv failure|Send failure|RPC failed; (HTTP 5\d\d|curl (?!22\b))|early EOF|unexpected disconnect|Empty reply from server|gnutls_handshake|SSL_ERROR|returned error: 5\d\d\b/i.test(output);
}

/** A git step's error as a GitHubTransientError, if git couldn't reach GitHub; else undefined. */
function gitTransient(err: unknown, repo: string): GitHubTransientError | undefined {
  if (!(err instanceof Error) || err instanceof GitHubApiError || !isGitNetworkFailure(err.message)) return undefined;
  return new GitHubTransientError(0, "git", repo, lastLine(err.message));
}

/** The last non-empty line of git's output: its fatal or error line. */
function lastLine(output: string): string {
  return (output.trim().split("\n").at(-1) ?? "").trim().slice(0, 300);
}

function nextLink(link: string | null): string | undefined {
  return link?.split(",").map((p) => /<([^>]+)>;\s*rel="next"/.exec(p)?.[1]).find((u) => u !== undefined);
}

interface User {
  readonly login: string;
}
/** A listing item as GitHub sends it, and as listActivity keeps it in the ListingCache: only the fields it reads. */
interface Issue {
  readonly id: number;
  readonly number: number;
  readonly user?: User;
  readonly created_at: string;
  readonly pull_request?: true;
  readonly labels: readonly string[];
}
interface IssueEvent {
  readonly id: number;
  readonly event: string;
  readonly actor?: User;
  readonly created_at: string;
  readonly label?: { readonly name: string };
  readonly issue?: { readonly number: number; readonly pull_request?: true };
}
interface IssueComment {
  readonly id: number;
  readonly user?: User;
  readonly created_at: string;
  readonly issue_url: string;
  readonly html_url: string;
  /** Kept only for a PR's comments, the only ones whose body becomes an event. */
  readonly body?: string | null;
}

type Raw = Record<string, unknown> & { user?: User | null; actor?: User | null };

/** The item's user or actor, left out for a deleted account (GitHub sends null): no one to check or credit. */
function login<K extends "user" | "actor">(key: K, user: User | null | undefined): { [P in K]?: User } {
  return (user?.login ? { [key]: { login: user.login } } : {}) as { [P in K]?: User };
}

function slimIssue(raw: unknown): Issue {
  const i = raw as Raw & { labels?: readonly (string | { readonly name?: string })[] };
  // GitHub documents each label as an object with a name, or as a bare string.
  const labels = (i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)).filter((l): l is string => !!l);
  return { id: i.id as number, number: i.number as number, ...login("user", i.user), created_at: i.created_at as string, ...(i.pull_request ? { pull_request: true as const } : {}), labels };
}

function slimIssueEvent(raw: unknown): IssueEvent {
  const e = raw as Raw & { label?: { name: string } | null; issue?: { number: number; pull_request?: unknown } | null };
  return {
    id: e.id as number,
    event: e.event as string,
    ...login("actor", e.actor),
    created_at: e.created_at as string,
    ...(e.label ? { label: { name: e.label.name } } : {}),
    ...(e.issue ? { issue: { number: e.issue.number, ...(e.issue.pull_request ? { pull_request: true as const } : {}) } } : {}),
  };
}

function slimIssueComment(raw: unknown): IssueComment {
  const c = raw as Raw;
  const html = c.html_url as string;
  return { id: c.id as number, ...login("user", c.user), created_at: c.created_at as string, issue_url: c.issue_url as string, html_url: html, ...(html.includes("/pull/") ? { body: (c.body as string | null | undefined) ?? null } : {}) };
}

interface PullRequestItem {
  readonly number: number;
  readonly html_url: string;
  readonly head: { readonly ref: string; readonly repo?: { readonly full_name: string } | null };
}

/** A check run as GitHub lists it: only the fields listCheckRuns reads. */
interface RawCheckRun {
  readonly name?: string;
  readonly status?: string; // queued, in_progress, completed, waiting, requested, pending
  readonly conclusion?: string | null;
  readonly html_url?: string;
  readonly app?: { readonly slug?: string } | null;
}

/** GitHub's compare lists at most this many files, and gives no way to page through the rest. */
const COMPARE_FILE_LIMIT = 300;

interface CompareFile {
  filename: string;
  status: string; // added, removed, modified, renamed, copied, changed, unchanged
  previous_filename?: string;
  patch?: string;
}

function toChangedFile(f: CompareFile): ChangedFile {
  const status: ChangedFile["status"] =
    f.status === "added" || f.status === "copied" ? "added" : f.status === "removed" ? "removed" : f.status === "renamed" ? "renamed" : "modified";
  // A unified-diff hunk's added lines start with "+". GitHub's patch has hunks only, no "+++" file header.
  const addedLines = f.patch === undefined ? undefined : f.patch.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1));
  return {
    path: f.filename,
    status,
    ...(status === "renamed" && f.previous_filename ? { previousPath: f.previous_filename } : {}),
    ...(addedLines === undefined ? {} : { addedLines }),
  };
}
