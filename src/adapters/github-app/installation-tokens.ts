// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// GitHub App authentication: an App JWT signed with the App's private key, the installation looked up per repo at
// runtime, and installation tokens scoped to one repo and to the permissions a step needs. A token is cached in this
// instance's memory, per repo and permission set, until shortly before it expires, so steps (and warm Lambda
// invocations) that need the same permissions share one mint (#26): GitHub limits an App's token requests. Tokens are
// returned to the caller only; they are never logged or put in the environment.
// Each request this makes to GitHub is reported (#25) as a GitHub call, by the same rules as the adapter's: what was
// called and how GitHub answered, never a body, the App JWT, or the minted token.
import { createSign } from "node:crypto";
import { GITHUB_CALL_EVENT, rateLimitHeaders, type GitHubCall } from "./github-calls.js";

export type Permission = "read" | "write";

/** GitHub App permission names, as in the "Create an installation access token" API. */
export type Permissions = Partial<Record<"contents" | "issues" | "pull_requests" | "checks" | "metadata", Permission>>;

export interface InstallationTokensOptions {
  readonly appId: string;
  /** Loads the App's PEM private key (e.g. from Secrets Manager). Called at most once per instance. */
  readonly privateKey: () => Promise<string>;
  readonly apiUrl?: string;
  readonly fetch?: typeof fetch;
  /** The clock tokens' and JWTs' lifetimes are measured on. */
  readonly now?: () => Date;
}

/** How long before a token expires it is replaced: well past any step's length, so no step's token runs out. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** Installation tokens last an hour. One with no `expires_at`, or a later one, is taken to last that long. */
const TOKEN_LIFETIME_MS = 60 * 60_000;

/** The step names token requests are logged under, so the load report counts them apart from the port steps. */
export const MINT_TOKEN_STEP = "mintToken";
export const FIND_INSTALLATION_STEP = "findInstallation";

export interface MintOptions {
  /** The port step the token is for, logged as `forStep`. */
  readonly forStep?: string;
  /** Told about each request this mint makes to GitHub. A failing listener never fails the mint. */
  readonly onCall?: (call: GitHubCall) => void;
}

export const GITHUB_API_URL = "https://api.github.com";

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(`GitHub ${method} ${path} failed with ${status}: ${detail}`);
    this.name = "GitHubApiError";
  }
}

/** The name a rate-limited request's error carries, which the Run workflow retries runFinished on. */
export const RATE_LIMITED_ERROR = "GitHubRateLimitedError";

/**
 * GitHub refused a request for a rate limit, primary or secondary: nothing was done. `until` is when GitHub says to
 * try again: `retry-after` if it gave one, the primary limit's reset if that ran out, else a minute, as GitHub's docs
 * ask ("wait for at least one minute before retrying").
 */
export class GitHubRateLimitedError extends GitHubApiError {
  constructor(
    status: number,
    method: string,
    path: string,
    detail: string,
    readonly until: Date,
  ) {
    super(status, method, path, detail);
    this.name = RATE_LIMITED_ERROR;
  }
}

/** The name a transient failure's error carries, which the Run workflow retries runFinished on, briefly (#31). */
export const TRANSIENT_ERROR = "GitHubTransientError";

/**
 * GitHub couldn't be reached (`status` 0: a connection reset, refused or timed out, a DNS failure, a body cut off), or
 * answered with a server error (5xx). Worth a quick retry. A write that got no answer may still have landed, so the
 * caller must be safe to repeat (ADR-0014).
 */
export class GitHubTransientError extends GitHubApiError {
  constructor(status: number, method: string, path: string, detail: string) {
    super(status, method, path, detail);
    this.name = TRANSIENT_ERROR;
    if (status === 0) this.message = `GitHub ${method} ${path} got no answer: ${detail}`;
  }
}

/** Node's and undici's error codes for a connection that failed or broke off. */
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/**
 * What went wrong, if `err` is a failure to reach GitHub rather than an answer from it: fetch's "fetch failed" (or
 * "terminated", for a body cut off), a timeout, or a network error code on the error or its cause. Undefined for
 * anything else, such as a malformed URL, which a retry won't fix.
 */
export function networkFailure(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const cause = (err as { cause?: unknown }).cause;
  const codeOf = (e: unknown) => (e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : undefined);
  const code = [codeOf(err), codeOf(cause)].find((c) => c !== undefined && NETWORK_CODES.has(c));
  const fetchFailed = err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated");
  const timedOut = err.name === "TimeoutError" || err.name === "AbortError";
  if (!code && !fetchFailed && !timedOut) return undefined;
  return code ? `${err.message} (${code})` : err.message;
}

/**
 * One request to GitHub and its body. A failure to reach GitHub, while sending or while reading the answer, is thrown
 * as a GitHubTransientError; `label` is how its message names the request.
 */
export async function fetchAnswer(fetchFn: typeof fetch, url: string, init: RequestInit, label: { method: string; path: string }): Promise<{ res: Response; text: string }> {
  try {
    const res = await fetchFn(url, init);
    return { res, text: await res.text() };
  } catch (err) {
    const failure = networkFailure(err);
    if (failure === undefined) throw err;
    throw new GitHubTransientError(0, label.method, label.path, failure);
  }
}

/** Whether GitHub's answer is a server error, which a retry may get past. */
export function isServerError(status: number): boolean {
  return status >= 500 && status <= 599;
}

/** Whether a response is GitHub's rate limit pushing back, and if so until when (see GitHubRateLimitedError). */
export function rateLimitedUntil(status: number, headers: Headers, body: string, now: Date): Date | undefined {
  const header = (name: string) => {
    const n = Number(headers.get(name) ?? NaN);
    return Number.isFinite(n) ? n : undefined;
  };
  const retryAfter = header("retry-after");
  const remaining = header("x-ratelimit-remaining");
  const limited = status === 429 || (status === 403 && (retryAfter !== undefined || remaining === 0 || /rate limit/i.test(body)));
  if (!limited) return undefined;
  if (retryAfter !== undefined) return new Date(now.getTime() + retryAfter * 1_000);
  const reset = header("x-ratelimit-reset");
  if (remaining === 0 && reset !== undefined && reset * 1_000 > now.getTime()) return new Date(reset * 1_000);
  return new Date(now.getTime() + 60_000);
}

interface CachedToken {
  readonly token: Promise<string>;
  /** When to stop handing the token out (its expiry less the margin); unset while the mint is in flight. */
  refreshAt?: number;
}

export class InstallationTokens {
  readonly #options: InstallationTokensOptions;
  readonly #fetch: typeof fetch;
  readonly #apiUrl: string;
  readonly #installations = new Map<string, number>(); // repo -> installation ID; not secret
  readonly #tokens = new Map<string, CachedToken>(); // repo + permission set -> the token, or its mint in flight
  #key: Promise<string> | undefined;

  constructor(options: InstallationTokensOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#apiUrl = options.apiUrl ?? GITHUB_API_URL;
  }

  /**
   * An installation token for `repo` only, with exactly `permissions`. A token minted earlier for the same repo and
   * permissions is reused until TOKEN_REFRESH_MARGIN_MS before it expires, and concurrent callers share one mint
   * (#26). A failed mint is not kept: the next caller mints again. Only a real mint reports to `options.onCall`.
   */
  mint(repo: string, permissions: Permissions, options: MintOptions = {}): Promise<string> {
    const key = tokenKey(repo, permissions);
    const cached = this.#tokens.get(key);
    if (cached && (cached.refreshAt === undefined || this.#now() < cached.refreshAt)) return cached.token;
    const entry: CachedToken = {
      token: this.#mint(repo, permissions, reporter(options)).then(
        ({ token, expiresAt }) => {
          entry.refreshAt = expiresAt - TOKEN_REFRESH_MARGIN_MS;
          return token;
        },
        (err: unknown) => {
          if (this.#tokens.get(key) === entry) this.#tokens.delete(key);
          throw err;
        },
      ),
    };
    this.#tokens.set(key, entry);
    return entry.token;
  }

  /**
   * Forgets `token` for this repo and permission set, after GitHub refused it (a 401), so the next caller mints a
   * fresh one. A token minted since is left alone.
   */
  async invalidate(repo: string, permissions: Permissions, token: string): Promise<void> {
    const key = tokenKey(repo, permissions);
    const cached = this.#tokens.get(key);
    if (!cached) return;
    const held = await cached.token.catch(() => undefined);
    if (held === token && this.#tokens.get(key) === cached) this.#tokens.delete(key);
  }

  /** One token request. A cached installation ID that GitHub answers 401 or 404 for is looked up again, once. */
  async #mint(repo: string, permissions: Permissions, report: Report): Promise<{ token: string; expiresAt: number }> {
    const wasCached = this.#installations.has(repo);
    try {
      return await this.#mintFor(await this.#installationFor(repo, report), repo, permissions, report);
    } catch (err) {
      if (!wasCached || !(err instanceof GitHubApiError) || (err.status !== 401 && err.status !== 404)) throw err;
      // The App was reinstalled (a new installation ID), or the cached ID is stale some other way.
      this.#installations.delete(repo);
      return this.#mintFor(await this.#installationFor(repo, report), repo, permissions, report);
    }
  }

  async #mintFor(installation: number, repo: string, permissions: Permissions, report: Report): Promise<{ token: string; expiresAt: number }> {
    const path = `/app/installations/${installation}/access_tokens`;
    const mintedAt = this.#now();
    // Creating a token is a POST, but it creates no content: GitHub's content-creation (secondary) limits cover
    // issues, comments, PRs, reviews and the like, not tokens. So it is logged with write=false. Apps have a separate
    // budget for token requests, which is why they are logged at all.
    const body = (await this.#appRequest("POST", path, { repositories: [repoName(repo)], permissions }, (answer) =>
      report({ step: MINT_TOKEN_STEP, repo, method: "POST", path, write: false, ...answer }),
    )) as { token?: unknown; expires_at?: unknown };
    const token = body.token;
    if (typeof token !== "string" || token.length === 0) throw new Error(`GitHub minted no installation token for ${repo}`);
    // Measured from before the request, so a slow answer can only make the token look older than it is.
    const latest = mintedAt + TOKEN_LIFETIME_MS;
    const stated = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
    return { token, expiresAt: Number.isFinite(stated) ? Math.min(stated, latest) : latest };
  }

  #now(): number {
    return (this.#options.now?.() ?? new Date()).getTime();
  }

  async #installationFor(repo: string, report: Report): Promise<number> {
    const cached = this.#installations.get(repo);
    if (cached !== undefined) return cached;
    const { owner, name } = splitRepo(repo);
    const body = (await this.#appRequest("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`, undefined, (answer) =>
      report({ step: FIND_INSTALLATION_STEP, repo, method: "GET", path: "/installation", write: false, ...answer }),
    )) as { id?: unknown };
    if (typeof body.id !== "number") throw new Error(`the GitHub App is not installed on ${repo}`);
    this.#installations.set(repo, body.id);
    return body.id;
  }

  /** One request with the App JWT. `answered` hears only GitHub's status, the timing and the rate-limit headers. */
  async #appRequest(method: string, path: string, json: unknown, answered: (answer: Answer) => void): Promise<unknown> {
    const jwt = await this.#jwt();
    const started = Date.now();
    const init: RequestInit = {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "software-factory",
        ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    };
    const { res, text } = await fetchAnswer(this.#fetch, `${this.#apiUrl}${path}`, init, { method, path });
    answered({ status: res.status, durationMs: Date.now() - started, ...rateLimitHeaders(res.headers) });
    if (isServerError(res.status)) throw new GitHubTransientError(res.status, method, path, errorDetail(text));
    if (!res.ok) throw new GitHubApiError(res.status, method, path, errorDetail(text));
    return text ? JSON.parse(text) : {};
  }

  /** An App JWT (RS256), valid for under 10 minutes, with `iat` backdated for clock skew as GitHub recommends. */
  async #jwt(): Promise<string> {
    // Loaded once per instance. A failed load (Secrets Manager throttling, say) is not kept: the next request retries.
    const loading = (this.#key ??= this.#options.privateKey());
    const key = await loading.catch((err: unknown) => {
      if (this.#key === loading) this.#key = undefined;
      throw err;
    });
    const now = Math.floor(this.#now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.#options.appId }));
    const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(key);
    return `${header}.${payload}.${base64url(signature)}`;
  }
}

type Answer = Pick<GitHubCall, "status" | "durationMs" | "retryAfterSec" | "rateLimitUsed" | "rateLimitRemaining" | "rateLimitResource">;
type Report = (call: Omit<GitHubCall, "event" | "forStep">) => void;

/** Reports a token request, tagged with the step it is for. Best effort: a throwing listener is ignored. */
function reporter(options: MintOptions): Report {
  return (call) => {
    try {
      options.onCall?.({ event: GITHUB_CALL_EVENT, ...call, ...(options.forStep === undefined ? {} : { forStep: options.forStep }) });
    } catch {
      // reporting is best effort
    }
  };
}

export function splitRepo(repo: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(repo);
  if (!match) throw new Error(`not an owner/name repo: ${JSON.stringify(repo)}`);
  return { owner: match[1]!, name: match[2]! };
}

/** The cache key for a repo's token with `permissions`, the same whatever order the permissions are listed in. */
function tokenKey(repo: string, permissions: Permissions): string {
  const sorted = Object.entries(permissions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${repo} ${JSON.stringify(sorted)}`;
}

function repoName(repo: string): string {
  return splitRepo(repo).name;
}

/** GitHub's error `message`, never the raw body (which could echo request content). */
export function errorDetail(text: string): string {
  try {
    const message = (JSON.parse(text) as { message?: unknown }).message;
    return typeof message === "string" ? message.slice(0, 300) : "no message";
  } catch {
    return "non-JSON response";
  }
}

function base64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}
