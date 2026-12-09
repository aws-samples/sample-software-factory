// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A Docker stand-in for Lambda MicroVMs that runs the real Runner image (runner/image, built as Lambda builds it) so
// the parts local mode skips are exercised: runuser and the factory user, the jobs' PATH, dockerd and Postgres from
// start.sh with an empty /run, and the lifecycle hooks in Lambda's documented shapes. Needs Docker; x86_64, as in Lambda.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { commitFiles, git } from "../../src/adapters/git.js";
import type { MicrovmControl, MicrovmStatus, RunMicrovmRequest } from "../../src/adapters/microvm/control.js";
import { IMAGE_DIR } from "./local-microvm.js";

const execFileP = promisify(execFile);
const docker = async (...args: string[]) => (await execFileP("docker", args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
const HOOKS = "/aws/lambda-microvms/runtime/v1";
export const DOCKER_IMAGE_TAG = "software-factory-runner-test";

/**
 * Builds runner/image with a stand-in Target repo's bundle as repo.bundle, the way the snapshot builder zips them.
 * The checkout it bakes in doesn't matter to Runs: they seed against a commit no snapshot has, so seeds carry everything.
 */
export async function buildRunnerImage(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runner-image-"));
  try {
    const ctx = join(dir, "ctx");
    await cp(IMAGE_DIR, ctx, { recursive: true });
    const repo = join(dir, "repo.git");
    await git(["init", "--bare", "-q", repo], { cwd: dir });
    const lock = { name: "stand-in", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "stand-in", version: "1.0.0" } } };
    const main = await commitFiles({
      cwd: repo,
      files: { "package.json": JSON.stringify({ name: "stand-in", version: "1.0.0" }), "package-lock.json": JSON.stringify(lock) },
      message: "stand-in Target repo",
      ident: { name: "test", email: "test@example.invalid" },
    });
    await git(["update-ref", "refs/remotes/origin/main", main], { cwd: repo });
    await git(["bundle", "create", "-q", join(ctx, "repo.bundle"), "refs/remotes/origin/main"], { cwd: repo });
    await docker("build", "--platform", "linux/amd64", "-q", "-t", DOCKER_IMAGE_TAG, ctx);
    return DOCKER_IMAGE_TAG;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Polls a hook until it stops answering 503 (or the connection isn't up yet), as Lambda does. */
async function callHook(base: string, hook: string, body?: string, timeoutMs = 120_000): Promise<number> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const status = await fetch(`${base}${HOOKS}/${hook}`, { method: "POST", headers: { "content-type": "application/json" }, ...(body ? { body } : {}) })
      .then((r) => r.status)
      .catch(() => 0);
    if ((status !== 0 && status !== 503) || Date.now() > until) return status;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Each run() starts a container of the image, waits for /ready as the image build does, then calls /run. */
export class DockerMicrovmControl implements MicrovmControl {
  readonly #image: string;
  readonly #containers = new Set<string>();

  constructor(image: string) {
    this.#image = image;
  }

  async run(req: RunMicrovmRequest): Promise<{ microvmId: string; endpoint: string }> {
    const { microvmId, ports } = await this.start();
    if ((await callHook(ports.hooks, "ready")) !== 200) throw new Error(`${microvmId}: /ready never answered 200`);
    // Lambda's /run body (https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html#microvms-launching-payload).
    const body = JSON.stringify({ microvmId, ...(req.runHookPayload !== undefined ? { runHookPayload: req.runHookPayload } : {}) });
    if ((await callHook(ports.hooks, "run", body)) !== 200) throw new Error(`${microvmId}: /run failed`);
    return { microvmId, endpoint: ports.agentd };
  }

  /** Starts a container and returns its loopback URLs, without calling any hook (for the build-hook tests). */
  async start(): Promise<{ microvmId: string; ports: { agentd: string; hooks: string } }> {
    const name = `sf-runner-test-${randomBytes(4).toString("hex")}`;
    // Privileged for dockerd (Lambda grants additionalOsCapabilities ALL); /run starts empty, as in a MicroVM.
    await docker("run", "-d", "--name", name, "--platform", "linux/amd64", "--privileged", "--tmpfs", "/run", "-p", "127.0.0.1::8080", "-p", "127.0.0.1::9000", this.#image);
    this.#containers.add(name);
    const port = async (p: number) => `http://127.0.0.1:${(await docker("port", name, `${p}/tcp`)).split("\n")[0]!.split(":").at(-1)}`;
    return { microvmId: name, ports: { agentd: await port(8080), hooks: await port(9000) } };
  }

  async logs(microvmId: string): Promise<string> {
    const { stdout, stderr } = await execFileP("docker", ["logs", microvmId]).catch(() => ({ stdout: "", stderr: "" }));
    return `${stdout}${stderr}`;
  }

  async get(microvmId: string): Promise<MicrovmStatus> {
    const running = await docker("inspect", "-f", "{{.State.Running}}", microvmId).catch(() => "false");
    return { state: running === "true" ? "RUNNING" : "TERMINATED", endpoint: "" };
  }

  async authToken(): Promise<string> {
    return "docker-proxy-token";
  }

  async terminate(microvmId: string): Promise<void> {
    this.#containers.delete(microvmId);
    await docker("rm", "-f", microvmId).catch(() => undefined);
  }

  async terminateAll(): Promise<void> {
    for (const id of [...this.#containers]) await this.terminate(id);
  }
}
