// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Talks to agentd, the exec server inside a MicroVM, through the MicroVM's endpoint, from outside the Runner.
// Each request carries the endpoint's JWE token (scoped to agentd's port) and the Run's job token.

export const AGENTD_PORT = 8080;

/** Who a job runs as in the VM: the unprivileged `factory` user, with Docker, for every Task, Verify included (#15). */
export type JobUser = "agent";

export interface JobRequest {
  readonly cmd: string;
  readonly as: JobUser;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  readonly timeoutSec?: number;
}

export interface JobStatus {
  readonly state: "running" | "done";
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface AgentdConnection {
  readonly endpoint: string;
  readonly proxyToken: string;
  readonly jobToken: string;
}

/**
 * agentd couldn't show a job: it said it has none (404), or the MicroVM's ingress answered for it (502, 503). Right
 * after a job starts this can be transient (#32), so the caller decides whether it fails the Run.
 */
export class AgentdJobNotSeen extends Error {
  constructor(
    readonly id: string,
    readonly status: number,
  ) {
    super(`agentd has no job ${id} (${status})`);
    this.name = "AgentdJobNotSeen";
  }
}

const NOT_SEEN = new Set([404, 502, 503]);

export class AgentdClient {
  readonly #fetch: typeof fetch;

  constructor(options: { fetch?: typeof fetch } = {}) {
    this.#fetch = options.fetch ?? fetch;
  }

  async health(c: AgentdConnection): Promise<{ ok: boolean; ready: boolean }> {
    const res = await this.#request(c, "GET", "/health").catch(() => undefined);
    if (!res?.ok) return { ok: false, ready: false };
    const body = (await res.json()) as { ok?: unknown; ready?: unknown };
    return { ok: body.ok === true, ready: body.ready === true };
  }

  async startJob(c: AgentdConnection, job: JobRequest): Promise<string> {
    const res = await this.#request(c, "POST", "/jobs", job);
    const body = (await res.json()) as { id?: unknown; error?: unknown };
    if (res.status !== 202 || typeof body.id !== "string") throw new Error(`agentd refused the job (${res.status}): ${String(body.error ?? "")}`);
    return body.id;
  }

  async job(c: AgentdConnection, id: string): Promise<JobStatus> {
    const res = await this.#request(c, "GET", `/jobs/${encodeURIComponent(id)}`);
    if (NOT_SEEN.has(res.status)) throw new AgentdJobNotSeen(id, res.status);
    if (!res.ok) throw new Error(`agentd has no job ${id} (${res.status})`);
    const body = (await res.json()) as Partial<JobStatus>;
    return { state: body.state === "done" ? "done" : "running", exitCode: typeof body.exitCode === "number" ? body.exitCode : null, stdout: String(body.stdout ?? ""), stderr: String(body.stderr ?? "") };
  }

  #request(c: AgentdConnection, method: string, path: string, body?: unknown): Promise<Response> {
    const base = /^https?:\/\//.test(c.endpoint) ? c.endpoint : `https://${c.endpoint}`;
    return this.#fetch(`${base.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        "X-aws-proxy-auth": c.proxyToken,
        "X-aws-proxy-port": String(AGENTD_PORT),
        "x-factory-job-token": c.jobToken,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
  }
}
