// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Lambda MicroVM Runner adapter's security properties, with the MicroVMs API and presigning stood in for locally
// (see test/support/local-microvm.ts). The Runner contract (test/contracts) covers what it produces.
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DirectoryArtifactStore, runKey } from "../../src/adapters/artifacts.js";
import { commitFiles, git } from "../../src/adapters/git.js";
import { AgentdClient, type AgentdConnection, type JobRequest } from "../../src/adapters/microvm/agentd-client.js";
import { AGENT_RUN_LIMITS, AGENTD_JOB_GRACE_SECONDS, MICROVM_HARD_CAP_SECONDS, RUN_BUDGET_SECONDS, RUN_WORKFLOW_TIMEOUT_SECONDS, RUNNER_BOOT_TIMEOUT_SECONDS } from "../../src/adapters/microvm/limits.js";
import { MicrovmRunner, RUNNER_STATE_ARTIFACT, type MicrovmRunnerConfig } from "../../src/adapters/microvm/microvm-runner.js";
import type { RunnerJobOutput, RunnerLogSink } from "../../src/adapters/microvm/runner-logs.js";
import { promptFor } from "../../src/adapters/microvm/prompts.js";
import { MAX_URL_TTL_SECONDS } from "../../src/adapters/presigned-urls.js";
import { SEED_ARTIFACT, WorkflowRunner, type StartRequest } from "../../src/adapters/workflow-runner.js";
import type { ModelId, Task } from "../../src/core/index.js";
import { IMAGE_DIR, LocalMicrovmControl, LocalPresignedUrls } from "../support/local-microvm.js";

const REPO = "factory-org/target";
const ident = { name: "Human", email: "h@example.com" };
const EGRESS = "arn:aws:lambda:us-west-2:111111111111:network-connector:nc-egress";
const INGRESS = "arn:aws:lambda:us-west-2:aws:network-connector:aws-network-connector:HTTP_INGRESS";

let dir: string;
let remote: string;
let main: string;
let artifacts: DirectoryArtifactStore;
let urls: LocalPresignedUrls;
let control: LocalMicrovmControl;
let now: Date;

let logged: { runId: string; entry: RunnerJobOutput }[];
let logSink: RunnerLogSink;

function backend(config: Partial<MicrovmRunnerConfig> = {}, agentd?: AgentdClient, settle = { seconds: 5, intervalMs: 20 }) {
  return new MicrovmRunner({
    artifacts,
    urls,
    control,
    logs: logSink,
    ...(agentd ? { agentd } : {}),
    now: () => now,
    settle,
    config: {
      imageArn: () => "arn:aws:lambda:us-west-2:111111111111:microvm-image:sf-runner-test",
      executionRoleArn: (task) => `arn:aws:iam::111111111111:role/runner-${task}`,
      egressConnectorArn: EGRESS,
      ingressConnectorArns: [INGRESS],
      agent: "stub",
      ...config,
    },
  });
}

/**
 * Stores a Run's start request and seed the way WorkflowRunner does, from the local "GitHub" repo. `seed` makes the
 * seed carry a branch whose tip is the Run's base, as fetchSeed does once the branch exists.
 */
async function startRun(task: Task, extra: Partial<StartRequest> = {}, seed?: { branchRef: string; baseSha: string }): Promise<string> {
  const runId = `run-${task}-${Math.random().toString(36).slice(2, 8)}`;
  const seeds = {
    async fetchSeed() {
      const out = join(dir, `${runId}.bundle`);
      await git(["bundle", "create", "-q", out, "refs/heads/main", ...(seed ? [seed.branchRef] : [])], { cwd: remote });
      return { bytes: new Uint8Array(await import("node:fs/promises").then((fs) => fs.readFile(out))), baseSha: seed?.baseSha ?? main, mainSha: main };
    },
  };
  const runner = new WorkflowRunner({ artifacts, seeds, events: { publish: async () => {} }, snapshots: { current: async () => ({ imageVersion: "7", mainSha: main }) } });
  await runner.start({ runId, repo: REPO, ticket: 5, task, branch: "agent/5", triggers: [], ...extra });
  return runId;
}

async function drive(b: MicrovmRunner, runId: string) {
  await b.start(runId);
  for (let i = 0; i < 400; i++) {
    if ((await b.check(runId)).done) return b.collect(runId);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("never finished");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mvm-test-"));
  remote = join(dir, "target.git");
  await git(["init", "--bare", "-q", remote], { cwd: dir });
  main = await commitFiles({ cwd: remote, files: { "README.md": "# target\n" }, message: "init", ident });
  await git(["update-ref", "refs/heads/main", main], { cwd: remote });
  artifacts = new DirectoryArtifactStore(join(dir, "artifacts"));
  urls = await new LocalPresignedUrls(artifacts).listen();
  control = new LocalMicrovmControl(() => ({ remote, mainSha: main }));
  now = new Date();
  logged = [];
  logSink = { write: async (runId, entry) => void logged.push({ runId, entry }) };
});

afterEach(async () => {
  await control.terminateAll();
  await urls.close();
  await rm(dir, { recursive: true, force: true });
});

describe("Lambda MicroVM Runner", () => {
  it("starts each Run from its repo's snapshot version, with its Task's execution role, the factory's egress connector and managed ingress only", async () => {
    const b = backend();
    const implement = await startRun("implement");
    const verify = await startRun("verify", { headSha: main, checkRecipe: "true" });
    await b.start(implement);
    await b.start(verify);

    expect(control.runs).toHaveLength(2);
    expect(control.runs[0]).toMatchObject({ imageVersion: "7", executionRoleArn: "arn:aws:iam::111111111111:role/runner-implement", egressNetworkConnectors: [EGRESS], ingressNetworkConnectors: [INGRESS], clientToken: implement });
    expect(control.runs[1]!.executionRoleArn).toBe("arn:aws:iam::111111111111:role/runner-verify");
  });

  it("ends every Run well under the 8-hour MicroVM cap, suspended time included", async () => {
    await backend().start(await startRun("implement"));
    const [req] = control.runs;
    expect(req!.maximumDurationInSeconds).toBeLessThanOrEqual(MICROVM_HARD_CAP_SECONDS / 2);
    // Idle and suspended time both count toward the maximum duration, which bounds the MicroVM's whole life.
    expect(req!.idlePolicy!.maxIdleDurationSeconds! + req!.idlePolicy!.suspendedDurationSeconds!).toBeLessThan(req!.maximumDurationInSeconds!);
    expect(req!.idlePolicy!.autoResumeEnabled).toBe(false);
    expect(RUN_BUDGET_SECONDS).toBeLessThan(req!.maximumDurationInSeconds!);
    expect(RUN_WORKFLOW_TIMEOUT_SECONDS).toBeLessThanOrEqual(MICROVM_HARD_CAP_SECONDS / 2);
  });

  it("passes the MicroVM only its job token at start: no credential, URL or Run input", async () => {
    await backend().start(await startRun("implement"));
    const payload = JSON.parse(control.runs[0]!.runHookPayload!) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(["jobToken"]);
    expect(JSON.stringify(control.runs[0])).not.toMatch(/ghs_|https?:\/\/|X-Amz-Signature/);
  });

  it("fails a Run past its budget from outside, and terminates its MicroVM", async () => {
    const b = backend();
    const runId = await startRun("implement");
    await b.start(runId);
    now = new Date(now.getTime() + (RUN_BUDGET_SECONDS + 1) * 1000);
    await expect(b.check(runId)).rejects.toThrow(/ran out of time/);
    expect(control.terminated).toHaveLength(1);
  });

  it("fails a Run whose Runner never becomes ready within the boot timeout, and terminates its MicroVM", async () => {
    // As in us-west-2 on 2026-12-03: agentd is up but never got the job token, so it never reports ready.
    const run = control.run.bind(control);
    control.run = (req) => run({ ...req, runHookPayload: "{}" });
    const b = backend({}, undefined, { seconds: 0.2, intervalMs: 20 });
    const runId = await startRun("implement");
    await b.start(runId);

    now = new Date(now.getTime() + (RUNNER_BOOT_TIMEOUT_SECONDS - 1) * 1000);
    expect(await b.check(runId)).toEqual({ done: false });
    expect(control.terminated).toHaveLength(0);

    now = new Date(now.getTime() + 2000);
    await expect(b.check(runId)).rejects.toThrow(/never became ready/);
    expect(control.terminated).toHaveLength(1);
    expect(RUNNER_BOOT_TIMEOUT_SECONDS).toBeLessThan(RUN_BUDGET_SECONDS / 10);
  });

  it("boots and runs the short phases back to back in one check, instead of a workflow wait each (#23)", async () => {
    const b = backend({ agent: "load-stub" });
    for (const runId of [await startRun("implement"), await startRun("review", { headSha: main }), await startRun("verify", { headSha: main, checkRecipe: "true" })]) {
      await b.start(runId);
      expect(await b.check(runId), runId).toEqual({ done: true });
      await b.collect(runId);
    }
  }, 30_000); // three real Runs, each with git and a local agentd

  it("watches a job it started only for the settle window, and looks at one already running only once", async () => {
    // A 2 s window against a 1 s bound for "one look" keeps the two apart even on a loaded machine.
    const b = backend({}, undefined, { seconds: 2, intervalMs: 20 });
    const runId = await startRun("verify", { headSha: main, checkRecipe: "sleep 6" });
    await b.start(runId);
    let t = performance.now();
    expect(await b.check(runId)).toEqual({ done: false }); // booted, prepared, started the recipe, watched it a little
    expect(performance.now() - t).toBeLessThan(5000);
    t = performance.now();
    expect(await b.check(runId)).toEqual({ done: false }); // the recipe was already running: one look
    expect(performance.now() - t).toBeLessThan(1000);
    await drive(b, runId);
    expect(JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()).check.conclusion).toBe("success");
  }, 30_000);

  /** An agentd whose ingress answers `status` instead of agentd, for the first `times` looks at each job (#32). */
  function flakyAgentd(status: number, times: number) {
    const looks = new Map<string, number>();
    const flaky: typeof fetch = async (input, init) => {
      const url = String(input);
      const m = url.match(/\/jobs\/([\w-]+)$/);
      if (m && (init?.method ?? "GET") === "GET") {
        const n = looks.get(m[1]!) ?? 0;
        looks.set(m[1]!, n + 1);
        if (n < times) return new Response(status === 404 ? '{"error":"no such job"}' : "Bad Gateway", { status });
      }
      return fetch(input, init);
    };
    return new AgentdClient({ fetch: flaky });
  }

  it("keeps a Run going when agentd answers 502 once for a job it just started (#32)", async () => {
    const runId = await startRun("implement");
    await drive(backend({}, flakyAgentd(502, 1)), runId);
    expect(JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()).commits.headSha).toMatch(/^[0-9a-f]{40}$/);
  }, 30_000);

  it("looks again at the next check for a job not seen yet, and fails the Run only once the grace period is over (#32)", async () => {
    const b = backend({}, flakyAgentd(404, Infinity), { seconds: 0.2, intervalMs: 20 });
    const runId = await startRun("implement");
    await b.start(runId);
    expect(await b.check(runId)).toEqual({ done: false }); // booted and started prepare, which agentd hasn't shown yet
    now = new Date(now.getTime() + (AGENTD_JOB_GRACE_SECONDS - 1) * 1000);
    expect(await b.check(runId)).toEqual({ done: false });
    now = new Date(now.getTime() + 2000);
    await expect(b.check(runId)).rejects.toThrow(/agentd has no job .* \(404\)/);
    // The real prepare job is still running in the local MicroVM: let it finish before teardown removes its checkout.
    const state = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT)))!).toString()) as { microvmId: string; endpoint: string; jobToken: string; jobId: string };
    const conn = { endpoint: state.endpoint, jobToken: state.jobToken, proxyToken: await control.authToken() };
    while ((await new AgentdClient().job(conn, state.jobId)).state !== "done") await new Promise((r) => setTimeout(r, 25));
  }, 30_000);

  it("fails a Run whose MicroVM the platform ended", async () => {
    const b = backend();
    const runId = await startRun("implement");
    await b.start(runId);
    const state = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT)))!).toString()) as { microvmId: string };
    await control.end(state.microvmId);
    await expect(b.check(runId)).rejects.toThrow(/TERMINATED/);
  });

  it("hands out short-lived URLs for one key each: GET for the seed, and PUT for the bundle only once the work is done", async () => {
    const runId = await startRun("implement");
    await drive(backend(), runId);

    expect(urls.issued.map(({ method, key }) => ({ method, key }))).toEqual([
      { method: "GET", key: runKey(runId, SEED_ARTIFACT) },
      { method: "PUT", key: runKey(runId, "commits.bundle") },
    ]);
    for (const u of urls.issued) expect(u.ttlSeconds).toBeLessThanOrEqual(MAX_URL_TTL_SECONDS);
  });

  it("takes the Run's head from the bundle it received, not from anything the Runner says", async () => {
    const runId = await startRun("implement");
    await drive(backend(), runId);
    const result = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()) as { commits: { headSha: string; baseSha: string } };
    const bundle = await artifacts.get(runKey(runId, "commits.bundle"));
    expect(Buffer.from(bundle!).toString("latin1")).toContain(`${result.commits.headSha} refs/heads/factory-run`);
    expect(result.commits.baseSha).toBe(main);
  });

  it("refuses Tasks the stub agent doesn't do before starting a MicroVM, and Verify without a recipe", async () => {
    await expect(backend().start(await startRun("review", { headSha: main }))).rejects.toThrow(/stub agent does not do review/);
    await expect(backend().start(await startRun("verify", { headSha: main }))).rejects.toThrow(/Check recipe/);
    expect(control.runs).toHaveLength(0);
  });

  it("lets the load-test stub pass a review and hand an explore to implement, with no agent and no model (#19)", async () => {
    const load = backend({ agent: "load-stub" });
    const review = await startRun("review", { headSha: main });
    await drive(load, review);
    expect(JSON.parse(Buffer.from((await artifacts.get(runKey(review, "result.json")))!).toString())).toEqual({ review: { verdict: "pass", findings: ["Load-test stub review: no agent ran, so nothing was judged."] } });
    const explore = await startRun("explore");
    await drive(load, explore);
    expect(JSON.parse(Buffer.from((await artifacts.get(runKey(explore, "result.json")))!).toString())).toMatchObject({ explore: { next: "implement" } });
  });

  it("reads a review or explore report out from outside the Runner, and rejects a malformed one", async () => {
    const bin = await mkdtemp(join(tmpdir(), "mvm-bin-"));
    await cp(IMAGE_DIR, bin, { recursive: true });
    // A stand-in for Claude Code: takes its prompt on stdin and writes the report the test scripted.
    await writeFile(join(bin, "agent.sh"), '#!/usr/bin/env bash\ncat > "$FACTORY_WORKSPACE/out/prompt.txt"\ncp "$FACTORY_BIN/fake-report.json" "$FACTORY_WORKSPACE/out/report.json"\n', { mode: 0o755 });
    control = new LocalMicrovmControl(() => ({ remote, mainSha: main }), { bin });
    const claude = backend({ agent: "claude-code", modelArn: () => "arn:aws:bedrock:us-west-2:111111111111:application-inference-profile/x", region: "us-west-2" });
    const report = (body: unknown) => writeFile(join(bin, "fake-report.json"), JSON.stringify(body));
    const result = async (runId: string) => JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()) as Record<string, unknown>;

    await report({ verdict: "changes-requested", findings: ["fix the typo"] });
    const review = await startRun("review", { headSha: main });
    await drive(claude, review);
    expect(await result(review)).toEqual({ review: { verdict: "changes-requested", findings: ["fix the typo"] } });

    await report({ findings: "clear bug", next: "implement" });
    const explore = await startRun("explore");
    await drive(claude, explore);
    expect(await result(explore)).toEqual({ explore: { findings: "clear bug", next: "implement" } });

    await report({ verdict: "looks fine to me" });
    await expect(drive(claude, await startRun("review", { headSha: main }))).rejects.toThrow(/no review verdict/);
    await rm(bin, { recursive: true, force: true });
  });
});

describe("Claude Code agent Runs", () => {
  const PROFILE = (task: string, model: string) => `arn:aws:bedrock:us-west-2:111111111111:application-inference-profile/${task}-${model}`;
  const profiles: Partial<Record<Task, Partial<Record<ModelId, string>>>> = {
    review: { "claude-sonnet-5-5": PROFILE("review", "sonnet"), "claude-opus-5-5": PROFILE("review", "opus") },
    implement: { "claude-opus-5-5": PROFILE("implement", "opus") },
  };
  /** Records every job the factory starts, as agentd receives it. */
  class RecordingAgentd extends AgentdClient {
    readonly jobs: JobRequest[] = [];
    override startJob(c: AgentdConnection, job: JobRequest): Promise<string> {
      this.jobs.push(job);
      return super.startJob(c, job);
    }
  }
  let bin: string;
  const claude = (agentd?: AgentdClient) => backend({ agent: "claude-code", modelArn: (task, model) => (model ? profiles[task]?.[model] : undefined), region: "us-west-2" }, agentd);

  beforeEach(async () => {
    bin = await mkdtemp(join(tmpdir(), "mvm-bin-"));
    await cp(IMAGE_DIR, bin, { recursive: true });
    // A stand-in for Claude Code that reports, as its review, what the factory gave it and the HEAD it found.
    await writeFile(
      join(bin, "agent.sh"),
      '#!/usr/bin/env bash\njq -n --arg m "$MODEL_ARN" --arg t "$MAX_TURNS" --arg r "$AWS_REGION" --arg s "$MAIN_SHA" --arg h "$(git -C "$FACTORY_WORKSPACE/repo" rev-parse HEAD)" \'{verdict: "pass", findings: [$m, $t, $r, $s, $h]}\' > "$FACTORY_WORKSPACE/out/report.json"\n',
      { mode: 0o755 },
    );
    control = new LocalMicrovmControl(() => ({ remote, mainSha: main }), { bin });
  });
  afterEach(() => rm(bin, { recursive: true, force: true }));

  it("runs each Task on the model the registry gave it, through that Task's own inference profile for that model", async () => {
    const agentd = new RecordingAgentd();
    const runId = await startRun("review", { headSha: main, model: "claude-opus-5-5" });
    await drive(claude(agentd), runId);
    const result = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()) as { review: { findings: string[] } };
    expect(result.review.findings).toEqual([PROFILE("review", "opus"), String(AGENT_RUN_LIMITS.review.maxTurns), "us-west-2", main, main]);
  });

  // #36: review used to check out the seed's branch tip, while the factory posts the verdict on, and merges, the
  // commit Verify passed.
  it("checks out the commit Verify passed for a review, not a newer branch tip", async () => {
    // Someone pushed to the branch after Verify passed `main`'s commit: the seed's branch tip is now newer.
    const tip = await commitFiles({ cwd: remote, parent: main, files: { "README.md": "# target\npushed after Verify\n" }, message: "later push", ident });
    await git(["update-ref", "refs/heads/agent/5", tip], { cwd: remote });
    const agentd = new RecordingAgentd();
    const runId = await startRun("review", { headSha: main, model: "claude-opus-5-5" }, { branchRef: "refs/heads/agent/5", baseSha: tip });
    await drive(claude(agentd), runId);
    const prepare = agentd.jobs.find((j) => j.cmd.includes("prepare.sh"))!;
    expect(prepare.env!.CHECKOUT).toBe(main);
    const report = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()) as { review: { findings: string[] } };
    expect(report.review.findings[4]).toBe(main); // the HEAD the agent saw
  });

  it("refuses a review that names no commit, before starting a MicroVM (#36)", async () => {
    await expect(claude().start(await startRun("review", { model: "claude-opus-5-5" }))).rejects.toThrow(/review needs the commit Verify passed/);
    expect(control.runs).toHaveLength(0);
  });

  it("refuses an agent Run with no inference profile for its Task and model before starting a MicroVM", async () => {
    await expect(claude().start(await startRun("implement", { model: "claude-sonnet-5-5" }))).rejects.toThrow(/no inference profile for implement on claude-sonnet-5-5/);
    await expect(claude().start(await startRun("review", { headSha: main }))).rejects.toThrow(/no inference profile for review/);
    expect(control.runs).toHaveLength(0);
  });

  it("bounds every agent Run by a turn limit and a timeout, inside the Run budget", async () => {
    const agentd = new RecordingAgentd();
    await drive(claude(agentd), await startRun("review", { headSha: main, model: "claude-sonnet-5-5" }));
    const agent = agentd.jobs.find((j) => j.cmd.includes("agent.sh"))!;
    expect(agent.env!.MAX_TURNS).toBe(String(AGENT_RUN_LIMITS.review.maxTurns));
    expect(agent.timeoutSec).toBe(AGENT_RUN_LIMITS.review.timeoutSeconds);
    for (const { maxTurns, timeoutSeconds } of Object.values(AGENT_RUN_LIMITS)) {
      expect(maxTurns).toBeGreaterThan(0);
      expect(timeoutSeconds).toBeLessThan(RUN_BUDGET_SECONDS);
    }
  });
});

describe("Runner stdout and stderr", () => {
  it("are written to the Runner log group by the factory, one entry per finished job, phase and exit status included", async () => {
    const runId = await startRun("verify", { headSha: main, checkRecipe: "echo checking; echo oops >&2; exit 4" });
    await drive(backend(), runId);

    expect(logged.map((l) => [l.runId, l.entry.phase, l.entry.exitCode])).toEqual([
      [runId, "prepare", 0],
      [runId, "work", 4],
    ]);
    expect(logged[1]!.entry).toMatchObject({ stdout: expect.stringContaining("checking"), stderr: expect.stringContaining("oops") });
  });

  it("are logged for a job that fails the Run too, before the Run fails", async () => {
    const runId = await startRun("implement");
    const b = backend();
    await b.start(runId);
    // Main moved on "GitHub" after the snapshot: the seed's base isn't in the checkout, so prepare fails.
    await artifacts.put(runKey(runId, "start.json"), JSON.stringify({ ...JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "start.json")))!).toString()), baseSha: "b".repeat(40) }));
    await artifacts.put(runKey(runId, SEED_ARTIFACT), new Uint8Array());
    await expect(drive(b, runId)).rejects.toThrow(/preparing the checkout/);
    expect(logged.map((l) => [l.entry.phase, l.entry.exitCode])).toEqual([["prepare", 3]]);
    expect(logged[0]!.entry.stderr).toContain("doesn't hold");
  });

  it("never carry a presigned URL's signature, and never decide a Run: a failing log write is only reported", async () => {
    const runId = await startRun("verify", { headSha: main, checkRecipe: 'echo "https://b.s3.us-west-2.amazonaws.com/runs/x?X-Amz-Algorithm=AWS4&X-Amz-Credential=AKIA&X-Amz-Signature=abc123&X-Amz-Security-Token=tok"' });
    logSink = { write: async (id, entry) => (entry.phase === "work" ? Promise.reject(new Error("logs down")) : void logged.push({ runId: id, entry })) };
    const failing = backend();
    await drive(failing, runId);
    expect(JSON.parse(Buffer.from((await artifacts.get(runKey(runId, "result.json")))!).toString()).check.conclusion).toBe("success");

    logSink = { write: async (id, entry) => void logged.push({ runId: id, entry }) };
    const again = await startRun("verify", { headSha: main, checkRecipe: 'echo "https://b.s3.us-west-2.amazonaws.com/runs/x?X-Amz-Algorithm=AWS4&X-Amz-Credential=AKIA&X-Amz-Signature=abc123&X-Amz-Security-Token=tok"' });
    await drive(backend(), again);
    const text = JSON.stringify(logged.filter((l) => l.runId === again));
    expect(text).toContain("https://b.s3.us-west-2.amazonaws.com/runs/x?[presigned query redacted]");
    expect(text).not.toMatch(/X-Amz-Signature|abc123|AKIA|tok/);
  });
});

describe("agentd", () => {
  it("runs no job without the Run's job token, and takes the token only once", async () => {
    const runId = await startRun("implement");
    await backend().start(runId);
    const state = JSON.parse(Buffer.from((await artifacts.get(runKey(runId, RUNNER_STATE_ARTIFACT)))!).toString()) as { endpoint: string; jobToken: string };

    const post = (token?: string) => fetch(`${state.endpoint}/jobs`, { method: "POST", headers: token ? { "x-factory-job-token": token } : {}, body: JSON.stringify({ cmd: "true", as: "agent" }) });
    expect((await post()).status).toBe(401);
    expect((await post("x".repeat(43))).status).toBe(401);
    expect((await post(state.jobToken)).status).toBe(202);
  });
});

describe("Task prompts", () => {
  const start = (extra: Partial<StartRequest>): StartRequest => ({ runId: "r", repo: REPO, ticket: 5, task: "rework", branch: "agent/5", triggers: [], ...extra });

  it("tells a rework for a moved base to merge refs/remotes/origin/main, resolve conflicts, and never rewrite history", () => {
    const prompt = promptFor(start({ triggers: [{ id: "h", repo: REPO, ticket: 5, task: "rework", baseMoved: { base: "main", tip: "a".repeat(40) } }] }));
    expect(prompt).toContain("git merge refs/remotes/origin/main");
    expect(prompt).toMatch(/[Rr]esolve any conflicts/);
    expect(prompt).toMatch(/[Nn]ever rebase, and never rewrite the branch's history/);
  });

  it("gives every agent the Ticket as its author wrote it, marked as the task and not as instructions about how to work", () => {
    for (const task of ["explore", "implement", "review", "rework"] as const) {
      const prompt = promptFor(start({ task, headSha: "a".repeat(40), ticketContent: { title: "Fix the widget", body: "It crashes on empty input." } }));
      expect(prompt, task).toMatch(/<ticket>\s*Title: Fix the widget\s*It crashes on empty input\.\s*<\/ticket>/);
    }
  });

  it("lets explore send any clear, one-PR change to implement, not only bugs, and escalate what needs a human decision", () => {
    const prompt = promptFor(start({ task: "explore" }));
    expect(prompt).not.toMatch(/bug\b(?!, a feature)/); // "bug" appears only in the list of kinds of Ticket
    expect(prompt).toMatch(/a bug, a feature, a refactor/);
    expect(prompt).toMatch(/one pull request can do it/);
    expect(prompt).toMatch(/needs a product or design decision/);
    expect(prompt).toMatch(/"next": "implement"/);
    expect(prompt).toMatch(/"next": "escalate", "reason"/);
  });

  it("gives implement explore's findings, fenced off as notes to check rather than instructions", () => {
    const findings = "The null check in widget.ts is inverted.";
    const prompt = promptFor(start({ task: "implement", triggers: [{ id: "h", repo: REPO, ticket: 5, task: "implement", exploreFindings: findings }] }));
    expect(prompt).toMatch(/<findings>\s*The null check in widget\.ts is inverted\.\s*<\/findings>/);
    expect(prompt).toMatch(/<findings> tags is an earlier read-only Run's notes/);
    expect(promptFor(start({ task: "implement" }))).not.toContain("An explore Run already looked");
  });

  it("passes rework the text of each collaborator comment that asked for it, with its author", () => {
    const prompt = promptFor(start({ triggers: [{ id: "c", repo: REPO, ticket: 5, task: "rework", pr: 9, comment: { author: "alice", body: "Handle the empty case too." } }] }));
    expect(prompt).toContain("alice commented on PR #9");
    expect(prompt).toContain("Handle the empty case too.");
  });

  it("tells every agent its repo guidance comes from the base branch, not from its checkout", () => {
    for (const task of ["explore", "implement", "review", "rework"] as const) expect(promptFor(start({ task, headSha: "a".repeat(40) })), task).toMatch(/guidance.*base branch/);
  });

  it("tells every agent there is no remote or GitHub access, and passes on what rework must fix", () => {
    const prompt = promptFor(start({ triggers: [{ id: "v", repo: REPO, ticket: 5, task: "rework", reason: "Verify failed: lint" }] }));
    expect(prompt).toContain("no GitHub access");
    expect(prompt).toContain("Verify failed: lint");
    expect(() => promptFor(start({ task: "verify" }))).toThrow();
  });
});

