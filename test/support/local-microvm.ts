// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Local stand-ins for the AWS side of the Lambda MicroVM Runner, so its adapter runs the Runner contract with no AWS
// account: a "MicroVM" is a local agentd process (the image's own runner/image/agentd.mjs and scripts) over a
// checkout of the snapshot's commit, and presigned URLs are served by a local HTTP server over the artifact store.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ArtifactStore } from "../../src/adapters/artifacts.js";
import { git } from "../../src/adapters/git.js";
import type { MicrovmControl, MicrovmStatus, RunMicrovmRequest } from "../../src/adapters/microvm/control.js";
import type { PresignedUrls } from "../../src/adapters/presigned-urls.js";

export const IMAGE_DIR = resolve(import.meta.dirname, "../../runner/image");

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
    s.on("error", fail);
  });
}

interface LocalVm {
  readonly dir: string;
  readonly process: ChildProcess;
  state: string;
}

/** Each run() starts agentd on loopback over a fresh checkout of `snapshot().mainSha`, then calls its /run hook. */
export class LocalMicrovmControl implements MicrovmControl {
  readonly runs: RunMicrovmRequest[] = [];
  readonly terminated: string[] = [];
  readonly #vms = new Map<string, LocalVm>();
  readonly #snapshot: () => { remote: string; mainSha: string };
  readonly #bin: string;

  /** `bin`: where the "image's" scripts are; defaults to the real ones in runner/image. */
  constructor(snapshot: () => { remote: string; mainSha: string }, options: { bin?: string } = {}) {
    this.#snapshot = snapshot;
    this.#bin = options.bin ?? IMAGE_DIR;
  }

  async run(req: RunMicrovmRequest): Promise<{ microvmId: string; endpoint: string }> {
    this.runs.push(req);
    const id = `mvm-local-${randomBytes(4).toString("hex")}`;
    const dir = await mkdtemp(join(tmpdir(), "local-microvm-"));
    const repo = join(dir, "repo");
    const { remote, mainSha } = this.#snapshot();
    await git(["init", "-q", repo], { cwd: dir });
    await git(["fetch", "-q", "--no-tags", remote, `${mainSha}:refs/heads/main`], { cwd: repo });
    await git(["checkout", "-q", "main"], { cwd: repo });
    const [port, hooks] = [await freePort(), await freePort()];
    const child = spawn(process.execPath, [join(IMAGE_DIR, "agentd.mjs")], {
      env: { ...process.env, FACTORY_LOCAL: "1", FACTORY_WORKSPACE: dir, FACTORY_BIN: this.#bin, AGENTD_PORT: String(port), HOOKS_PORT: String(hooks) },
      stdio: "ignore",
    });
    this.#vms.set(id, { dir, process: child, state: "RUNNING" });
    for (let i = 0; i < 100; i++) {
      // What Lambda does on start: POST the /run hook a JSON body carrying the MicroVM's ID and runHookPayload as a
      // string field (https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html#microvms-launching-payload).
      const body = JSON.stringify({ microvmId: id, ...(req.runHookPayload !== undefined ? { runHookPayload: req.runHookPayload } : {}) });
      const ok = await fetch(`http://127.0.0.1:${hooks}/aws/lambda-microvms/runtime/v1/run`, { method: "POST", headers: { "content-type": "application/json" }, body }).then((r) => r.ok).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return { microvmId: id, endpoint: `http://127.0.0.1:${port}` };
  }

  /** Test driver: the platform ends the MicroVM (its maximum duration, say). */
  async end(microvmId: string, state = "TERMINATED"): Promise<void> {
    const vm = this.#vms.get(microvmId);
    if (vm) vm.state = state;
  }

  async get(microvmId: string): Promise<MicrovmStatus> {
    const vm = this.#vms.get(microvmId);
    return { state: vm?.state ?? "TERMINATED", endpoint: "" };
  }

  async authToken(): Promise<string> {
    return "local-proxy-token";
  }

  async terminate(microvmId: string): Promise<void> {
    this.terminated.push(microvmId);
    const vm = this.#vms.get(microvmId);
    if (!vm || vm.state === "TERMINATED") return;
    vm.state = "TERMINATED";
    vm.process.kill("SIGKILL");
    await rm(vm.dir, { recursive: true, force: true });
  }

  async terminateAll(): Promise<void> {
    for (const id of this.#vms.keys()) await this.terminate(id);
  }
}

/** Presigned URLs for one key each, served locally; they expire and only allow the method they were minted for. */
export class LocalPresignedUrls implements PresignedUrls {
  readonly issued: { method: "GET" | "PUT"; key: string; ttlSeconds: number }[] = [];
  readonly #grants = new Map<string, { method: "GET" | "PUT"; key: string; expires: number }>();
  readonly #server: Server;
  readonly #host: string;
  #port = 0;

  /** `host`: the name minted URLs use (host.docker.internal, for containers). The server binds loopback whatever it is. */
  constructor(artifacts: ArtifactStore, options: { host?: string } = {}) {
    this.#host = options.host ?? "127.0.0.1";
    this.#server = createServer(async (req, res) => {
      const grant = this.#grants.get((req.url ?? "").slice(1));
      if (!grant || grant.method !== req.method || Date.now() > grant.expires) return void res.writeHead(403).end();
      if (req.method === "GET") {
        const body = await artifacts.get(grant.key);
        return void (body ? res.writeHead(200).end(body) : res.writeHead(404).end());
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      await artifacts.put(grant.key, Buffer.concat(chunks));
      res.writeHead(200).end();
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((ok) => this.#server.listen(0, "127.0.0.1", ok));
    this.#port = (this.#server.address() as { port: number }).port;
    return this;
  }

  close(): Promise<void> {
    return new Promise((ok) => this.#server.close(() => ok()));
  }

  get(key: string, ttlSeconds: number): Promise<string> {
    return this.#grant("GET", key, ttlSeconds);
  }

  put(key: string, ttlSeconds: number): Promise<string> {
    return this.#grant("PUT", key, ttlSeconds);
  }

  async #grant(method: "GET" | "PUT", key: string, ttlSeconds: number): Promise<string> {
    this.issued.push({ method, key, ttlSeconds });
    const id = randomBytes(16).toString("hex");
    this.#grants.set(id, { method, key, expires: Date.now() + ttlSeconds * 1000 });
    return `http://${this.#host}:${this.#port}/${id}`;
  }
}
