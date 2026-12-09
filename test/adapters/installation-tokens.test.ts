// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubApiError, GitHubTransientError, InstallationTokens, TOKEN_REFRESH_MARGIN_MS, TRANSIENT_ERROR } from "../../src/adapters/github-app/installation-tokens.js";

const REPO = "factory-org/target";
const OTHER = "factory-org/other";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

/** A stand-in for GitHub's App endpoints. `mint` answers each token request; by default a token valid for an hour. */
function fakeGitHub(clock: { now: Date }, options: { mint?: (n: number) => Response | Promise<Response>; installation?: (n: number) => Response } = {}) {
  let mints = 0;
  let lookups = 0;
  const requests: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname.endsWith("/installation")) {
      const n = ++lookups;
      return options.installation?.(n) ?? Response.json({ id: 77 });
    }
    if (url.pathname.endsWith("/access_tokens")) {
      const n = ++mints;
      if (options.mint) return options.mint(n);
      return Response.json({ token: `ghs_test_${n}`, expires_at: new Date(clock.now.getTime() + 3_600_000).toISOString() });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetchFn, requests, mints: () => mints, lookups: () => lookups };
}

function tokens(api: ReturnType<typeof fakeGitHub>, clock: { now: Date }, extra: Partial<ConstructorParameters<typeof InstallationTokens>[0]> = {}) {
  return new InstallationTokens({ appId: "1", privateKey: async () => privateKey, fetch: api.fetchFn, now: () => clock.now, ...extra });
}

describe("InstallationTokens: reuse (#26)", () => {
  it("reuses one token for the same repo and permissions, and mints apart for other permissions or repos", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    const t = tokens(api, clock);

    const a = await t.mint(REPO, { issues: "write" });
    expect(await t.mint(REPO, { issues: "write" })).toBe(a);
    expect(api.mints()).toBe(1);

    const read = await t.mint(REPO, { issues: "read" });
    expect(read).not.toBe(a);
    const other = await t.mint(OTHER, { issues: "write" });
    expect(other).not.toBe(a);
    expect(api.mints()).toBe(3);
  });

  it("treats the same permissions in any key order as one permission set", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    const t = tokens(api, clock);
    const a = await t.mint(REPO, { issues: "read", pull_requests: "read" });
    expect(await t.mint(REPO, { pull_requests: "read", issues: "read" })).toBe(a);
    expect(api.mints()).toBe(1);
  });

  it("refreshes a token once it is within the safety margin of expiring", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    const t = tokens(api, clock);
    const first = await t.mint(REPO, { contents: "read" });

    clock.now = new Date(clock.now.getTime() + 3_600_000 - TOKEN_REFRESH_MARGIN_MS - 1_000);
    expect(await t.mint(REPO, { contents: "read" })).toBe(first);
    clock.now = new Date(clock.now.getTime() + 2_000);
    const second = await t.mint(REPO, { contents: "read" });
    expect(second).not.toBe(first);
    expect(api.mints()).toBe(2);
    expect(TOKEN_REFRESH_MARGIN_MS).toBeGreaterThanOrEqual(5 * 60_000);
  });

  it("assumes an hour's life when GitHub gives no expiry, and never trusts an expiry past an hour", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const start = clock.now.getTime();
    const api = fakeGitHub(clock, { mint: (n) => Response.json({ token: `ghs_${n}`, ...(n === 1 ? {} : { expires_at: new Date(start + 10 * 3_600_000).toISOString() }) }) });
    const t = tokens(api, clock);
    await t.mint(REPO, { contents: "read" });
    clock.now = new Date(start + 3_600_000 - TOKEN_REFRESH_MARGIN_MS + 1_000);
    expect(await t.mint(REPO, { contents: "read" })).toBe("ghs_2");
    clock.now = new Date(clock.now.getTime() + 3_600_000 - TOKEN_REFRESH_MARGIN_MS + 1_000);
    expect(await t.mint(REPO, { contents: "read" })).toBe("ghs_3");
  });

  it("shares one mint between concurrent callers", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const api = fakeGitHub(clock, { mint: async (n) => (await gate, Response.json({ token: `ghs_${n}` })) });
    const t = tokens(api, clock);

    const all = Promise.all([t.mint(REPO, { checks: "write" }), t.mint(REPO, { checks: "write" }), t.mint(REPO, { checks: "write" })]);
    release();
    expect(await all).toEqual(["ghs_1", "ghs_1", "ghs_1"]);
    expect(api.mints()).toBe(1);
    expect(api.lookups()).toBe(1);
  });

  it("never caches a failed mint", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock, { mint: (n) => (n === 1 ? Response.json({ message: "Server Error" }, { status: 500 }) : Response.json({ token: `ghs_${n}` })) });
    const t = tokens(api, clock);

    const [a, b] = await Promise.allSettled([t.mint(REPO, { issues: "read" }), t.mint(REPO, { issues: "read" })]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected"); // the concurrent caller shared the failed request...
    expect(await t.mint(REPO, { issues: "read" })).toBe("ghs_2"); // ...but the next one mints again
  });

  it("never caches a failed private key load", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    let loads = 0;
    const t = tokens(api, clock, { privateKey: async () => (++loads === 1 ? Promise.reject(new Error("throttled")) : privateKey) });
    await expect(t.mint(REPO, { issues: "read" })).rejects.toThrow(/throttled/);
    expect(await t.mint(REPO, { issues: "read" })).toBe("ghs_test_1");
    expect(loads).toBe(2);
  });

  it("drops a token GitHub rejected, so the next caller mints a fresh one, but not one minted since", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    const t = tokens(api, clock);
    const first = await t.mint(REPO, { issues: "write" });

    await t.invalidate(REPO, { issues: "write" }, first);
    const second = await t.mint(REPO, { issues: "write" });
    expect(second).not.toBe(first);

    await t.invalidate(REPO, { issues: "write" }, first); // a late report about the old token leaves the new one be
    expect(await t.mint(REPO, { issues: "write" })).toBe(second);
    expect(api.mints()).toBe(2);
  });
});

describe("InstallationTokens: the installation ID (#26)", () => {
  it("looks a repo's installation up once per instance", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    const t = tokens(api, clock);
    await t.mint(REPO, { issues: "read" });
    await t.mint(REPO, { issues: "write" });
    await t.mint(REPO, { contents: "read" });
    expect(api.lookups()).toBe(1);
    expect(api.mints()).toBe(3);
  });

  for (const status of [401, 404]) {
    it(`drops a cached installation ID GitHub answers ${status} for, looks it up again and retries once`, async () => {
      const clock = { now: new Date("2026-12-08T10:00:00Z") };
      const api = fakeGitHub(clock, { mint: (n) => (n === 2 ? Response.json({ message: "nope" }, { status }) : Response.json({ token: `ghs_${n}` })) });
      const t = tokens(api, clock);
      await t.mint(REPO, { issues: "read" });
      expect(await t.mint(REPO, { issues: "write" })).toBe("ghs_3");
      expect(api.lookups()).toBe(2);
    });
  }

  it("retries a rejected mint only once, and not at all when the installation ID was just looked up", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock, { mint: (n) => (n === 1 ? Response.json({ token: "ghs_1" }) : Response.json({ message: "Not Found" }, { status: 404 })) });
    const t = tokens(api, clock);
    await t.mint(REPO, { issues: "read" });
    await expect(t.mint(REPO, { issues: "write" })).rejects.toThrow(/404/);
    expect(api.mints()).toBe(3); // the first, then the cached ID's 404, then one retry after a fresh lookup
    expect(api.lookups()).toBe(2);

    const fresh = fakeGitHub(clock, { mint: () => Response.json({ message: "Not Found" }, { status: 404 }) });
    await expect(tokens(fresh, clock).mint(REPO, { issues: "read" })).rejects.toThrow(/404/);
    expect([fresh.lookups(), fresh.mints()]).toEqual([1, 1]);
  });
});

describe("InstallationTokens: transient failures (#31)", () => {
  /** What undici's fetch throws when the connection fails: a TypeError whose cause carries the socket's error code. */
  const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`read ${code}`), { code }) });

  it("names a network error in the installation lookup GitHubTransientError, which the Run workflow retries runFinished on", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock);
    const t = tokens(api, clock, {
      fetch: async (input, init) => {
        if (String(input).endsWith("/installation")) throw fetchFailed("ECONNRESET");
        return api.fetchFn(input, init);
      },
    });
    const err = await t.mint(REPO, { issues: "read" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubTransientError);
    expect(err).toMatchObject({ name: TRANSIENT_ERROR });
    expect((err as Error).message).toMatch(/GET \/repos\/factory-org\/target\/installation.*ECONNRESET/);
  });

  it("names a GitHub server error on a mint GitHubTransientError, and never caches it", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock, { mint: (n) => (n === 1 ? Response.json({ message: "Bad Gateway" }, { status: 502 }) : Response.json({ token: `ghs_${n}` })) });
    const t = tokens(api, clock);
    const err = await t.mint(REPO, { issues: "read" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubTransientError);
    expect(err).toMatchObject({ name: TRANSIENT_ERROR, status: 502 });
    expect(await t.mint(REPO, { issues: "read" })).toBe("ghs_2");
  });

  it("leaves a refusal a retry won't fix as it was", async () => {
    const clock = { now: new Date("2026-12-08T10:00:00Z") };
    const api = fakeGitHub(clock, { installation: () => Response.json({ message: "Not Found" }, { status: 404 }) });
    const err = await tokens(api, clock).mint(REPO, { issues: "read" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubApiError);
    expect(err).not.toBeInstanceOf(GitHubTransientError);
  });
});
