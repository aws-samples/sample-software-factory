// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// agentd: the Runner's exec primitive inside a Lambda MicroVM, plus its lifecycle hooks.
//
// The factory drives every Run from outside: it starts jobs here and polls them for their exit status through the
// MicroVM endpoint, which only admits requests carrying a JWE token minted with lambda:CreateMicrovmAuthToken, scoped
// to this port. Nothing inside the VM reports a Run's outcome, and nothing here holds a credential.
//
// Code running inside the VM (the agent, or the code under test during Verify) can reach this port on loopback, so
// every job request must also carry the Run's job token. The factory passes it in RunMicrovm's runHookPayload, which
// Lambda delivers to the /run hook when the MicroVM starts, before any job runs; agentd keeps it in memory only, and
// accepts it once. Every job, Verify's Check recipe included, runs as the unprivileged `factory` user in the `docker`
// group. Docker access is root-equivalent, so code under test could take over this VM, agentd included, and forge
// Verify's exit status. That is accepted (ADR-0005, #15): the PR already controls the test scripts the recipe runs,
// so review and the merge decision, not this VM, are what stand between a PR and main.
//
// Local test mode (FACTORY_LOCAL=1, never set in the image) runs jobs as the current user.
import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";

const HOST = process.env.AGENTD_HOST ?? "127.0.0.1";
const PORT = Number(process.env.AGENTD_PORT ?? 8080);
const HOOKS_HOST = process.env.HOOKS_HOST ?? "127.0.0.1";
const HOOKS_PORT = Number(process.env.HOOKS_PORT ?? 9000);
const LOCAL = process.env.FACTORY_LOCAL === "1";
const WORKSPACE = process.env.FACTORY_WORKSPACE ?? "/workspace";
const BIN = process.env.FACTORY_BIN ?? "/opt/factory";
const MAX_OUTPUT = 256 * 1024;
const MAX_BODY = 1024 * 1024;
const MAX_JOB_SECONDS = 8 * 3600;
const HOOK_PREFIX = "/aws/lambda-microvms/runtime/v1/";
const USERS = { agent: ["/usr/sbin/runuser", "-u", "factory", "-g", "factory", "-G", "docker", "--"] };

let jobToken; // set once, by the /run hook
const jobs = new Map();
const validate = {};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const tail = (s) => (s.length > MAX_OUTPUT ? s.slice(-MAX_OUTPUT) : s);

function authorized(req) {
  const given = Buffer.from(String(req.headers["x-factory-job-token"] ?? ""));
  if (!jobToken || given.length !== jobToken.length) return false;
  return timingSafeEqual(given, jobToken);
}

function startJob({ cmd, as, env = {}, stdin = "", timeoutSec = 1800 }) {
  if (typeof cmd !== "string" || !(as in USERS)) throw new Error("a job needs cmd and as (agent)");
  const id = randomUUID();
  const job = { id, as, state: "running", startedAt: Date.now(), stdout: "", stderr: "", exitCode: null, signal: null };
  jobs.set(id, job);
  const prefix = LOCAL ? [] : USERS[as];
  const argv = [...prefix, "bash", "-c", cmd];
  // A clean environment: nothing of agentd's own leaks into a job.
  const jobEnv = {
    PATH: LOCAL ? `${BIN}:${process.env.PATH}` : `${BIN}:/usr/local/bin:/usr/bin:/bin`,
    HOME: LOCAL ? (process.env.HOME ?? "/tmp") : `${WORKSPACE}/home`,
    LANG: "C.UTF-8",
    CI: "1",
    FACTORY_WORKSPACE: WORKSPACE,
    FACTORY_BIN: BIN,
    ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])),
  };
  const child = spawn(argv[0], argv.slice(1), { cwd: `${WORKSPACE}/repo`, env: jobEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }, Math.min(Number(timeoutSec) || 1800, MAX_JOB_SECONDS) * 1000);
  child.stdout.on("data", (c) => (job.stdout = tail(job.stdout + c)));
  child.stderr.on("data", (c) => (job.stderr = tail(job.stderr + c)));
  child.on("error", (e) => {
    clearTimeout(timer);
    Object.assign(job, { state: "done", exitCode: 127, stderr: tail(job.stderr + String(e)) });
  });
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    Object.assign(job, { state: "done", exitCode: code ?? 128, signal, durationMs: Date.now() - job.startedAt });
  });
  child.stdin.on("error", () => {});
  child.stdin.end(String(stdin));
  return job;
}

const view = (job) => ({ id: job.id, state: job.state, exitCode: job.exitCode, signal: job.signal, stdout: job.stdout, stderr: job.stderr });

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://agentd");
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, ready: jobToken !== undefined });
    if (!authorized(req)) return send(res, 401, { error: "job token required" });
    if (req.method === "POST" && url.pathname === "/jobs") {
      const job = startJob(JSON.parse((await readBody(req)) || "{}"));
      return send(res, 202, { id: job.id, state: job.state });
    }
    const m = url.pathname.match(/^\/jobs\/([\w-]+)$/);
    if (req.method === "GET" && m) {
      const job = jobs.get(m[1]);
      return job ? send(res, 200, view(job)) : send(res, 404, { error: "no such job" });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 400, { error: String(e?.message ?? e) });
  }
}).listen(PORT, HOST, () => console.log(`agentd on ${HOST}:${PORT}`));

// Lifecycle hooks, called by Lambda inside the VM. Not reachable through the MicroVM endpoint (tokens are scoped to PORT).
createServer(async (req, res) => {
  const body = await readBody(req).catch(() => "");
  if (!req.url.startsWith(HOOK_PREFIX)) return send(res, 404, {});
  switch (req.url.slice(HOOK_PREFIX.length)) {
    case "ready":
      // start.sh writes warm-failed when a service didn't come up: fail the build rather than snapshot it.
      if (LOCAL || existsSync("/tmp/warm-done")) return send(res, 200, {});
      return existsSync("/tmp/warm-failed") ? send(res, 500, { error: "a Runner service failed to start" }) : send(res, 503, {});
    case "validate": {
      // Warm what a Run touches first, so the snapshot's pages are prefetched (ADR-0005, condition 2). Lambda wants
      // 503 at once while work is pending, so the warm-up runs as a background job.
      // warm.sh always exits 0, so anything else means agent jobs can't run in this image: fail the build.
      validate.job ??= startJob({ cmd: `${BIN}/warm.sh`, as: "agent", timeoutSec: 900 });
      if (validate.job.state !== "done") return send(res, 503, {});
      return validate.job.exitCode === 0 ? send(res, 200, {}) : send(res, 500, { error: `the warm-up job exited ${validate.job.exitCode}: ${validate.job.stderr.slice(-500)}` });
    }
    case "run": {
      // The Run's job token. Accepted once: anything inside the VM calling this later can't replace it. Lambda's body is
      // {"microvmId": ..., "runHookPayload": "<RunMicrovm's string>"}, and the factory's string is {"jobToken": ...}.
      if (jobToken === undefined) {
        try {
          const token = JSON.parse(JSON.parse(body).runHookPayload).jobToken;
          if (typeof token === "string" && token.length >= 32) jobToken = Buffer.from(token);
        } catch {}
        // Never log the token; only whether one arrived, so a Run stuck before "ready" can be told apart.
        console.log(jobToken === undefined ? "agentd: /run carried no usable job token" : "agentd: job token received");
      }
      return send(res, 200, {});
    }
    default:
      return send(res, 200, {});
  }
}).listen(HOOKS_PORT, HOOKS_HOST, () => console.log(`agentd hooks on ${HOOKS_HOST}:${HOOKS_PORT}`));
