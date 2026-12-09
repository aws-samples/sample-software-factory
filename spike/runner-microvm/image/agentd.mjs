// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// In-VM control server for the Runner spike (#2): the "exec" primitive of the Runner interface, plus lifecycle hooks.
// No auth of its own. Lambda's MicroVM endpoint is the only ingress and rejects any request without a valid JWE token
// (X-aws-proxy-auth). Binds loopback unless AGENTD_HOST says otherwise; the image sets it, see the Dockerfile.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const HOST = process.env.AGENTD_HOST ?? "127.0.0.1";
const PORT = Number(process.env.AGENTD_PORT ?? 8080);
const HOOKS_PORT = Number(process.env.HOOKS_PORT ?? 9000);
const MAX_OUTPUT = 256 * 1024;
const HOOK_PREFIX = "/aws/lambda-microvms/runtime/v1/";

const jobs = new Map();
const validate = {};
const lifecycle = { bootedAt: new Date().toISOString(), events: [] };

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1024 * 1024) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const tail = (s) => (s.length > MAX_OUTPUT ? `…[truncated ${s.length - MAX_OUTPUT} chars]…` + s.slice(-MAX_OUTPUT) : s);

function startJob({ cmd, cwd = "/workspace/repo", timeoutSec = 1800 }) {
  const id = randomUUID();
  const job = { id, cmd, cwd, state: "running", startedAt: Date.now(), stdout: "", stderr: "", exitCode: null };
  jobs.set(id, job);
  const child = spawn("bash", ["-lc", cmd], { cwd, env: { ...process.env, CI: "1" } });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutSec * 1000);
  child.stdout.on("data", (c) => (job.stdout = tail(job.stdout + c)));
  child.stderr.on("data", (c) => (job.stderr = tail(job.stderr + c)));
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    Object.assign(job, { state: "done", exitCode: code, signal, durationMs: Date.now() - job.startedAt });
  });
  return job;
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, now: Date.now(), ...lifecycle });
    if (req.method === "POST" && url.pathname === "/jobs") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (typeof body.cmd !== "string") return send(res, 400, { error: "cmd required" });
      const { id, state } = startJob(body);
      return send(res, 202, { id, state });
    }
    const m = url.pathname.match(/^\/jobs\/([\w-]+)$/);
    if (req.method === "GET" && m) {
      const job = jobs.get(m[1]);
      return job ? send(res, 200, job) : send(res, 404, { error: "no such job" });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: String(e) });
  }
}).listen(PORT, HOST);

const ok = (cmd) => {
  try {
    execFileSync("bash", ["-lc", cmd], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
};

createServer(async (req, res) => {
  const body = await readBody(req).catch(() => "");
  if (!req.url.startsWith(HOOK_PREFIX)) return send(res, 404, {});
  const hook = req.url.slice(HOOK_PREFIX.length);
  lifecycle.events.push({ hook, at: new Date().toISOString(), body: body.slice(0, 2048) });
  switch (hook) {
    case "ready":
      return existsSync("/tmp/warm-done") ? send(res, 200, {}) : send(res, 503, {});
    case "validate": {
      // Exercise what a Run touches first, so Lambda prefetches those pages of the snapshot. The first `npm run check`
      // on a fresh MicroVM took 58 s against 4 s warm (lazy snapshot loading), so run it here. Lambda wants 503 back at
      // once while work is pending, so the check runs as a background job. Docker is probed, not required: a build
      // where dockerd failed is still a result the spike needs to record.
      if (process.env.WARM_CHECKS_IN_VALIDATE !== "0") {
        validate.job ??= startJob({ cmd: "npm run check > /tmp/validate-check.log 2>&1", timeoutSec: 900 });
        if (validate.job.state !== "done") return send(res, 503, {});
      }
      ok("docker info");
      return ok("pg_isready -h 127.0.0.1") && ok("node -e 1") ? send(res, 200, {}) : send(res, 503, {});
    }
    case "run":
      try {
        writeFileSync("/tmp/run-hook.json", body);
      } catch {}
      return send(res, 200, {});
    default:
      return send(res, 200, {});
  }
}).listen(HOOKS_PORT, HOST);

console.log(`agentd listening on ${HOST}:${PORT}, hooks on ${HOST}:${HOOKS_PORT}`);
