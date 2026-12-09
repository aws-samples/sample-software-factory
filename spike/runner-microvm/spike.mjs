#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Driver for the Runner spike (#2). Shells out to the AWS CLI (lambda-microvms) and talks to agentd in the MicroVM.
// Requires SPIKE_PROFILE and SPIKE_REGION; there is no default profile on purpose.
//
//   node spike/runner-microvm/spike.mjs package                 zip Dockerfile + repo bundle, upload to S3
//   node spike/runner-microvm/spike.mjs image <s3-uri> [--memory MiB] [--name n]   create or update the image
//   node spike/runner-microvm/spike.mjs run [--vpc|--nat] [--shell]   start a MicroVM (VPC egress via the EIP or NAT connector)
//   node spike/runner-microvm/spike.mjs exec <id> <cmd...>      run a command in the MicroVM
//   node spike/runner-microvm/spike.mjs probe <id>              Docker, Postgres, disk, checks, egress
//   node spike/runner-microvm/spike.mjs suspend|resume|terminate <id>
//   node spike/runner-microvm/spike.mjs latency <n> [--vpc]     n sequential start/terminate cycles
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, "results");
const PROFILE = process.env.SPIKE_PROFILE;
const REGION = process.env.SPIKE_REGION;
if (!PROFILE || !REGION) {
  console.error("Set SPIKE_PROFILE and SPIKE_REGION (for example SPIKE_PROFILE=dev SPIKE_REGION=us-west-2).");
  process.exit(2);
}
const DEFAULT_IMAGE = "runner-spike-ref";
const BASE_IMAGE = `arn:aws:lambda:${REGION}:aws:microvm-image:al2023-1`;
const managedConnector = (kind) => `arn:aws:lambda:${REGION}:aws:network-connector:aws-network-connector:${kind}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const aws = (...args) => {
  const out = execFileSync("aws", [...args, "--profile", PROFILE, "--region", REGION, "--output", "json"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.trim() ? JSON.parse(out) : {};
};
const mvm = (cmd, ...args) => aws("lambda-microvms", cmd, ...args);
// The API rejects bare image names despite the docs' examples, so always pass the ARN.
let account;
const imageArn = (name) => {
  account ??= aws("sts", "get-caller-identity").Account;
  return `arn:aws:lambda:${REGION}:${account}:microvm-image:${name}`;
};
const flag = (name) => process.argv.includes(name);
const opt = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const record = (kind, data) => {
  mkdirSync(resultsDir, { recursive: true });
  const row = { kind, at: new Date().toISOString(), ...data };
  appendFileSync(join(resultsDir, "measurements.jsonl"), JSON.stringify(row) + "\n");
  console.log(JSON.stringify(row, null, 2));
  return row;
};

let stackOutputs;
const output = (key) => {
  stackOutputs ??= Object.fromEntries(
    aws("cloudformation", "describe-stacks", "--stack-name", "RunnerSpike").Stacks[0].Outputs.map((o) => [o.OutputKey, o.OutputValue]),
  );
  if (!stackOutputs[key]) throw new Error(`RunnerSpike stack has no output ${key}`);
  return stackOutputs[key];
};

// --- package ---
function packageArtifact() {
  const repo = resolve(process.env.SPIKE_REPO_DIR ?? join(here, "../../../cohort-005-project"));
  const ref = process.env.SPIKE_REPO_REF ?? "refs/remotes/origin/live-run-through";
  const stage = mkdtempSync(join(tmpdir(), "runner-spike-"));
  for (const f of ["Dockerfile", "agentd.mjs", "start.sh"]) copyFileSync(join(here, "image", f), join(stage, f));
  execFileSync("git", ["-C", repo, "bundle", "create", join(stage, "repo.bundle"), ref], { stdio: "inherit" });
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "--short", ref], { encoding: "utf8" }).trim();
  const zip = join(stage, "artifact.zip");
  execFileSync("zip", ["-j", "-q", zip, ...["Dockerfile", "agentd.mjs", "start.sh", "repo.bundle"].map((f) => join(stage, f))]);
  const key = `artifacts/${DEFAULT_IMAGE}-${sha}-${Date.now()}.zip`;
  const uri = `s3://${output("ArtifactBucket")}/${key}`;
  execFileSync("aws", ["s3", "cp", zip, uri, "--profile", PROFILE, "--region", REGION], { stdio: "inherit" });
  record("package", { uri, repoRef: ref, repoSha: sha, zipBytes: statSync(zip).size, bundleBytes: statSync(join(stage, "repo.bundle")).size });
}

// --- image ---
async function buildImage(uri) {
  if (!uri?.startsWith("s3://")) throw new Error("usage: image <s3-uri>");
  const name = opt("--name", DEFAULT_IMAGE);
  const memory = Number(opt("--memory", 4096));
  const common = [
    "--code-artifact", `uri=${uri}`,
    "--base-image-arn", BASE_IMAGE,
    "--build-role-arn", output("BuildRoleArn"),
    "--cpu-configurations", "architecture=X86_64",
    "--resources", `minimumMemoryInMiB=${memory}`,
    "--additional-os-capabilities", "ALL",
    "--logging", JSON.stringify({ cloudWatch: { logGroup: `/aws/lambda-microvms/${name}` } }),
    "--hooks", JSON.stringify({
      port: 9000,
      microvmHooks: { run: "ENABLED", runTimeoutInSeconds: 30 },
      microvmImageHooks: { ready: "ENABLED", readyTimeoutInSeconds: 3600, validate: "ENABLED", validateTimeoutInSeconds: 600 },
    }),
  ];
  const arn = imageArn(name);
  const building = (s) => ["CREATING", "UPDATING"].includes(s);
  const existing = mvm("list-microvm-images").items?.find((i) => i.imageArn === arn || (i.name ?? i.imageName) === name);
  let started;
  if (existing && building(existing.state)) {
    // A build is already in flight (for example, this script crashed while polling): wait for it instead.
    started = existing;
    console.log(`re-attaching to ${existing.state} build`);
  } else {
    started = existing
      ? mvm("update-microvm-image", "--image-identifier", arn, ...common)
      : mvm("create-microvm-image", "--name", name, ...common);
    console.log(`${existing ? "update" : "create"}: ${started.state} version ${started.imageVersion ?? "?"}`);
  }
  let img;
  for (;;) {
    img = mvm("get-microvm-image", "--image-identifier", arn);
    if (!building(img.state)) break;
    process.stdout.write(`${new Date().toISOString()} ${img.state}\n`);
    await sleep(15_000);
  }
  const versionId = started.imageVersion ?? img.latestActiveImageVersion ?? img.latestFailedImageVersion;
  const version = mvm("get-microvm-image-version", "--image-identifier", arn, "--image-version", versionId);
  // Build time from the service's own timestamps, so a re-attached wait still measures the whole build.
  const buildSeconds = Math.round((Date.parse(img.updatedAt) - Date.parse(started.updatedAt ?? started.createdAt ?? img.createdAt)) / 1000);
  record("image", { name, uri, memory, state: img.state, buildSeconds, image: img, version });
}

// --- run / connect ---
async function token(id) {
  const res = mvm("create-microvm-auth-token", "--microvm-identifier", id, "--expiration-in-minutes", "60", "--allowed-ports", '[{"port":8080}]');
  const t = res.authToken;
  return typeof t === "string" ? t : t["X-aws-proxy-auth"];
}
async function agent(id, path, init = {}) {
  const vm = (agent.vms ??= {})[id] ?? (agent.vms[id] = { endpoint: mvm("get-microvm", "--microvm-identifier", id).endpoint, token: await token(id) });
  const res = await fetch(`https://${vm.endpoint}${path}`, {
    ...init,
    headers: { "X-aws-proxy-auth": vm.token, "X-aws-proxy-port": "8080", "content-type": "application/json", ...init.headers },
  });
  return { status: res.status, body: await res.text() };
}

async function runMicrovm({ nat = flag("--nat"), vpc = flag("--vpc") || nat, shell = flag("--shell") } = {}) {
  const image = opt("--image", DEFAULT_IMAGE);
  const ingress = [managedConnector("HTTP_INGRESS"), ...(shell ? [managedConnector("SHELL_INGRESS")] : [])];
  const egress = nat ? output("EgressConnectorNatArn") : vpc ? output("EgressConnectorArn") : managedConnector("INTERNET_EGRESS");
  const t0 = now();
  const run = mvm(
    "run-microvm",
    "--image-identifier", imageArn(image),
    "--ingress-network-connectors", ...ingress,
    "--egress-network-connectors", egress,
    "--execution-role-arn", output("ExecutionRoleArn"),
    "--logging", JSON.stringify({ cloudWatch: { logGroup: output("RuntimeLogGroup") } }),
    "--idle-policy", JSON.stringify({ autoResumeEnabled: true, maxIdleDurationSeconds: 3600, suspendedDurationSeconds: 1800 }),
    "--maximum-duration-in-seconds", "7200",
  );
  const tApi = now();
  const id = run.microvmId;
  let state = run.state;
  while (state !== "RUNNING") {
    if (["TERMINATED", "TERMINATING"].includes(state)) throw new Error(`MicroVM ${id} went ${state}`);
    await sleep(200);
    state = mvm("get-microvm", "--microvm-identifier", id).state;
  }
  const tRunning = now();
  let health;
  for (let i = 0; i < 300; i++) {
    health = await agent(id, "/health").catch((e) => ({ status: 0, body: String(e) }));
    if (health.status === 200) break;
    await sleep(200);
  }
  const tHealthy = now();
  return record("run", {
    microvmId: id,
    image,
    egress: nat ? "vpc-nat" : vpc ? "vpc-eip" : "internet",
    apiMs: Math.round(tApi - t0),
    toRunningMs: Math.round(tRunning - t0),
    toFirstResponseMs: Math.round(tHealthy - t0),
    healthStatus: health.status,
    endpoint: run.endpoint,
  });
}

async function exec(id, cmd, { quiet = false, timeoutSec = 1800 } = {}) {
  const t0 = now();
  const started = await agent(id, "/jobs", { method: "POST", body: JSON.stringify({ cmd, timeoutSec }) });
  if (started.status !== 202) throw new Error(`exec start ${started.status}: ${started.body}`);
  const { id: job } = JSON.parse(started.body);
  for (;;) {
    await sleep(2000);
    const r = await agent(id, `/jobs/${job}`);
    if (r.status !== 200) throw new Error(`exec poll ${r.status}: ${r.body}`);
    const j = JSON.parse(r.body);
    if (j.state === "done") {
      if (!quiet) {
        process.stdout.write(j.stdout);
        process.stderr.write(j.stderr);
        console.error(`[exit ${j.exitCode} in ${Math.round((now() - t0) / 1000)}s]`);
      }
      return { exitCode: j.exitCode, stdout: j.stdout, stderr: j.stderr, wallMs: Math.round(now() - t0) };
    }
  }
}

const PROBES = {
  dockerMode: "cat /tmp/docker-mode",
  dockerRun: "docker run --rm public.ecr.aws/docker/library/postgres:17-alpine postgres --version",
  dockerPostgres:
    "docker rm -f pgspike >/dev/null 2>&1; docker run -d --name pgspike -e POSTGRES_PASSWORD=spike public.ecr.aws/docker/library/postgres:17-alpine >/dev/null " +
    "&& for i in $(seq 1 60); do docker exec pgspike pg_isready -U postgres && break; sleep 1; done; docker exec pgspike psql -U postgres -tAc 'select version()'; docker rm -f pgspike >/dev/null",
  nativePostgres: "psql -h 127.0.0.1 -U postgres -tAc 'select version()'",
  resources: "nproc; free -m; df -h / /workspace; du -sh /workspace/repo /workspace/repo/node_modules /root/.agent-browser 2>/dev/null; docker system df 2>/dev/null",
  checks: "git status --short | head; time npm run check",
  imdsCredentials: "env | grep -i -E 'AWS_(ACCESS|SECRET|SESSION|CONTAINER)' | sed -E 's/=.{4}.*/=<redacted>/'; curl -s -m 3 -o /dev/null -w 'imds %{http_code}\\n' http://169.254.169.254/latest/meta-data/ || true",
  egress:
    "for u in https://registry.npmjs.org/ https://github.com/ https://example.com/ https://pypi.org/; do " +
    "printf '%s ' $u; curl -s -m 8 -o /dev/null -w '%{http_code}\\n' $u || echo fail; done; " +
    "printf 'dig example.com via resolver: '; dig +short +time=3 example.com; " +
    "printf 'dig via 8.8.8.8: '; dig +short +time=3 @8.8.8.8 example.com || true; " +
    "printf 'direct IP https://1.1.1.1: '; curl -s -m 8 -o /dev/null -w '%{http_code}\\n' https://1.1.1.1/ || echo fail; " +
    "cat /etc/resolv.conf",
};

async function probe(id) {
  const only = opt("--only");
  for (const [name, cmd] of Object.entries(PROBES)) {
    if (only && !only.split(",").includes(name)) continue;
    console.error(`--- ${name}`);
    const r = await exec(id, cmd, { quiet: true });
    record("probe", { microvmId: id, probe: name, exitCode: r.exitCode, wallMs: r.wallMs, stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-4000) });
  }
}

async function timed(kind, id, cmd, until) {
  const t0 = now();
  mvm(cmd, "--microvm-identifier", id);
  let state;
  do {
    await sleep(200);
    state = mvm("get-microvm", "--microvm-identifier", id).state;
  } while (state !== until);
  const extra = kind === "resume" ? { firstResponseStatus: (await agent(id, "/health")).status } : {};
  return record(kind, { microvmId: id, ms: Math.round(now() - t0), ...extra });
}

async function latency(n) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const r = await runMicrovm();
    rows.push(r);
    mvm("terminate-microvm", "--microvm-identifier", r.microvmId);
  }
  const stat = (k) => {
    const v = rows.map((r) => r[k]).sort((a, b) => a - b);
    return { min: v[0], p50: v[Math.floor(v.length / 2)], max: v.at(-1) };
  };
  record("latency-summary", { n, egress: rows[0].egress, toRunningMs: stat("toRunningMs"), toFirstResponseMs: stat("toFirstResponseMs") });
}

const [cmd, ...rest] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.match(/^--(memory|name|image|only)$/));
const commands = {
  package: () => packageArtifact(),
  image: () => buildImage(rest[0]),
  run: () => runMicrovm(),
  exec: async () => process.exit((await exec(rest[0], rest.slice(1).join(" "))).exitCode ?? 1),
  probe: () => probe(rest[0]),
  suspend: () => timed("suspend", rest[0], "suspend-microvm", "SUSPENDED"),
  resume: () => timed("resume", rest[0], "resume-microvm", "RUNNING"),
  terminate: () => console.log(mvm("terminate-microvm", "--microvm-identifier", rest[0]).state ?? "ok"),
  latency: () => latency(Number(rest[0] ?? 5)),
};
// A Map holds only the subcommands above, so the operator's argv can't reach inherited Object members.
const command = new Map(Object.entries(commands)).get(cmd);
if (!command) {
  console.error(`unknown command ${cmd}; see the header of ${fileURLToPath(import.meta.url)}`);
  process.exit(2);
}
await command();
