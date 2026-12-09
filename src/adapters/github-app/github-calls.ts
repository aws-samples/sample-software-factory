// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// One log entry per request the factory makes to GitHub (#19), so a load test can count write calls per Ticket and per
// minute, and see GitHub's rate limits push back. GitHub's secondary limits count requests, not port steps: one step
// can make several (marking a PR ready is a GET and a GraphQL mutation), so entries are per request, tagged with the
// step. Entries carry no request or response bodies and no tokens: only what was called and how GitHub answered.
// Token requests are entries too (#25): each installation-token mint (a cached token makes none, #26), and the
// installation lookup.

/** Marks a log entry as one GitHub request. Logs Insights queries select on it. */
export const GITHUB_CALL_EVENT = "github-call";

export interface GitHubCall {
  readonly event: typeof GITHUB_CALL_EVENT;
  /**
   * The GitHub port step (or seed source step) that made the request. Token requests have their own steps (#25):
   * `mintToken` (create an installation token) and `findInstallation` (look up the repo's installation).
   */
  readonly step: string;
  /** The Target repo the request was for, so a load report can count requests per repo (#40). */
  readonly repo?: string;
  /** For a token request: the port step the token was for. */
  readonly forStep?: string;
  /** The HTTP method, or the git command for git-over-HTTPS (`git ls-remote`, `git fetch`, `git push`). */
  readonly method: string;
  /**
   * The path relative to the repo (`/issues/12/comments`, `/installation`), `/graphql`, an App path
   * (`/app/installations/{id}/access_tokens`; the installation ID is not secret), or the ref for git. No query string.
   */
  readonly path: string;
  /** The HTTP status, or for git the exit code (0 for success). */
  readonly status: number;
  /** Whether the request can create or change content, and so counts toward GitHub's content-creation limits. */
  readonly write: boolean;
  readonly durationMs: number;
  /** GitHub's `retry-after` header, in seconds: set when a secondary rate limit pushed back. */
  readonly retryAfterSec?: number;
  /**
   * GitHub's `x-ratelimit-used`, `x-ratelimit-remaining` and `x-ratelimit-resource` headers, for the primary rate
   * limit. A listing's 304 (#35) carries them too: if 304s are free, `used` doesn't rise from one to the next.
   */
  readonly rateLimitUsed?: number;
  readonly rateLimitRemaining?: number;
  readonly rateLimitResource?: string;
}

/** The rate-limit facts in a response's headers, and nothing else from them. */
export function rateLimitHeaders(headers: Headers): Pick<GitHubCall, "retryAfterSec" | "rateLimitUsed" | "rateLimitRemaining" | "rateLimitResource"> {
  const number = (name: string) => {
    const value = headers.get(name);
    const n = value === null ? NaN : Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  const retryAfterSec = number("retry-after");
  const rateLimitUsed = number("x-ratelimit-used");
  const rateLimitRemaining = number("x-ratelimit-remaining");
  const rateLimitResource = headers.get("x-ratelimit-resource") ?? undefined;
  return {
    ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
    ...(rateLimitUsed === undefined ? {} : { rateLimitUsed }),
    ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
    ...(rateLimitResource === undefined ? {} : { rateLimitResource: rateLimitResource.slice(0, 40) }),
  };
}
