// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The per-repo Runner snapshot builder, on Lambda MicroVM images. A build zips the Runner image's files with a bundle
// of main that the factory fetched outside the Runner with a read-only token (so private Target repos work), and
// creates a new version of the repo's MicroVM image from it. Each version's description records main's commit, which
// is what Runs started from it cut their seed's delta against, and the Runner image definition's hash (the image's
// files and build settings), which the core compares with the current one to rebuild after a factory deploy.
import { createHash } from "node:crypto";
import {
  CreateMicrovmImageCommand,
  DeleteMicrovmImageVersionCommand,
  GetMicrovmImageCommand,
  GetMicrovmImageVersionCommand,
  ListMicrovmImageVersionsCommand,
  UpdateMicrovmImageCommand,
  type CreateMicrovmImageRequest,
  type LambdaMicrovmsClient,
} from "@aws-sdk/client-lambda-microvms";
import type { ArtifactStore } from "../artifacts.js";
import type { SeedSource } from "../github-app/github-app-adapter.js";
import type { Snapshot, SnapshotSource } from "../workflow-runner.js";
import { zip } from "../zip.js";
import { SNAPSHOT_BUILD_TIMEOUT_MS, type SnapshotBuild, type SnapshotPort } from "../../core/index.js";
import { runnerImageArn, runnerImageName } from "./images.js";
import { RUN_WORKFLOW_TIMEOUT_SECONDS } from "./limits.js";

/** Snapshot code artifacts and build records live under this prefix of the artifact bucket. */
export const SNAPSHOTS_PREFIX = "snapshots/";
const SHA = /^[0-9a-f]{40}$/;

export interface MicrovmImageInfo {
  readonly state: string;
  readonly latestActiveImageVersion?: string;
}

/** One version of a Runner image, as listed. */
export interface MicrovmImageVersionInfo {
  readonly version: string;
  /** The build's state: PENDING, IN_PROGRESS, SUCCESSFUL, FAILED, DELETING, DELETED or DELETE_FAILED. */
  readonly state: string;
  readonly createdAt: Date;
  readonly updatedAt?: Date;
}

/** The MicroVM images API, as the snapshot builder uses it. */
export interface MicrovmImages {
  get(imageArn: string): Promise<MicrovmImageInfo | undefined>;
  versionDescription(imageArn: string, version: string): Promise<string | undefined>;
  /** Creates the image, or with `existing` (its ARN) a new version of it. */
  build(req: CreateMicrovmImageRequest, existing?: string): Promise<void>;
  versions(imageArn: string): Promise<MicrovmImageVersionInfo[]>;
  deleteVersion(imageArn: string, version: string): Promise<void>;
}

export class SdkMicrovmImages implements MicrovmImages {
  readonly #client: LambdaMicrovmsClient;

  constructor(client: LambdaMicrovmsClient) {
    this.#client = client;
  }

  async get(imageArn: string): Promise<MicrovmImageInfo | undefined> {
    try {
      const out = await this.#client.send(new GetMicrovmImageCommand({ imageIdentifier: imageArn }));
      return { state: String(out.state), ...(out.latestActiveImageVersion ? { latestActiveImageVersion: out.latestActiveImageVersion } : {}) };
    } catch (err) {
      if (err instanceof Error && err.name === "ResourceNotFoundException") return undefined;
      throw err;
    }
  }

  async versionDescription(imageArn: string, version: string): Promise<string | undefined> {
    const out = await this.#client.send(new GetMicrovmImageVersionCommand({ imageIdentifier: imageArn, imageVersion: version }));
    return out.description;
  }

  async build(req: CreateMicrovmImageRequest, existing?: string): Promise<void> {
    if (existing === undefined) {
      await this.#client.send(new CreateMicrovmImageCommand(req));
      return;
    }
    const { name: _name, tags: _tags, ...update } = req;
    await this.#client.send(new UpdateMicrovmImageCommand({ ...update, imageIdentifier: existing }));
  }

  async versions(imageArn: string): Promise<MicrovmImageVersionInfo[]> {
    const out: MicrovmImageVersionInfo[] = [];
    let nextToken: string | undefined;
    do {
      const page = await this.#client.send(new ListMicrovmImageVersionsCommand({ imageIdentifier: imageArn, ...(nextToken ? { nextToken } : {}) }));
      for (const v of page.items ?? []) {
        if (!v.imageVersion || !v.createdAt) continue;
        out.push({ version: v.imageVersion, state: String(v.state), createdAt: v.createdAt, ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}) });
      }
      nextToken = page.nextToken;
    } while (nextToken);
    return out;
  }

  async deleteVersion(imageArn: string, version: string): Promise<void> {
    await this.#client.send(new DeleteMicrovmImageVersionCommand({ imageIdentifier: imageArn, imageVersion: version }));
  }
}

/** The newest versions of a Runner image kept whatever their age, to roll back to or debug. */
export const KEEP_IMAGE_VERSIONS = 3;
/** At most this many versions are deleted per build, so a long backlog of them can't hold up the core's tick. */
export const MAX_VERSION_DELETES_PER_BUILD = 20;
/**
 * How long after a newer version took over an older one may still be in use: a Run that started from the older one
 * just before ends within the Run workflow's timeout, and its MicroVM with it.
 */
export const IMAGE_VERSION_RETIRE_MS = RUN_WORKFLOW_TIMEOUT_SECONDS * 1000;

const BUSY_VERSION_STATES = new Set(["PENDING", "IN_PROGRESS", "DELETING", "DELETED"]);

/**
 * Which of a Runner image's versions no Run can be using (#45). Kept: the newest KEEP_IMAGE_VERSIONS, the latest
 * active one (new Runs start from it), any still building or being deleted, any built version newer than the latest
 * active one, and any built version a newer successful one hasn't surely replaced for IMAGE_VERSION_RETIRE_MS. A failed version never ran anything, so only the newest rule
 * keeps it. Oldest first.
 */
export function retiredImageVersions(versions: readonly MicrovmImageVersionInfo[], latestActive: string | undefined, now: Date): string[] {
  const newestFirst = [...versions].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const retired: string[] = [];
  const activeAt = newestFirst.findIndex((v) => v.version === latestActive);
  newestFirst.forEach((v, i) => {
    if (i < KEEP_IMAGE_VERSIONS || v.version === latestActive || BUSY_VERSION_STATES.has(v.state)) return;
    if (v.state !== "FAILED") {
      // Only a version older than the latest active one is behind it; without one, nothing is known to be.
      if (activeAt < 0 || i < activeAt) return;
      // The latest a newer successful version could have taken over: by the end of its build's timeout, or by its
      // last update if that came later.
      const tookOver = newestFirst
        .slice(0, i)
        .filter((w) => w.state === "SUCCESSFUL")
        .map((w) => Math.max(w.createdAt.getTime() + SNAPSHOT_BUILD_TIMEOUT_MS, w.updatedAt?.getTime() ?? 0));
      if (!tookOver.length || now.getTime() - Math.min(...tookOver) < IMAGE_VERSION_RETIRE_MS) return;
    }
    retired.push(v.version);
  });
  return retired.reverse();
}

export interface MicrovmSnapshotsOptions {
  readonly seeds: SeedSource;
  readonly tips: { mainTip(repo: string): Promise<string> };
  /** Where code artifacts and build records go: the factory's artifact bucket. */
  readonly store: ArtifactStore;
  readonly images: MicrovmImages;
  /** The Runner image's files (runner/image), zipped with the repo's bundle. */
  readonly imageFiles: () => Promise<Readonly<Record<string, Uint8Array>>>;
  readonly env: { readonly partition?: string; readonly region: string; readonly account: string };
  readonly buildRoleArn: string;
  readonly logGroup?: string;
  readonly memoryMiB?: number;
  readonly now?: () => Date;
}

interface BuildRecord {
  readonly mainSha: string;
  /** Absent in records written before definitions were recorded. */
  readonly definitionHash?: string;
  readonly startedAt: string;
}

/** Hex characters of the definition's SHA-256 kept: plenty to tell definitions apart, short enough for a description. */
const DEFINITION_HASH_CHARS = 32;

export class MicrovmSnapshots implements SnapshotPort, SnapshotSource {
  readonly #o: MicrovmSnapshotsOptions;

  constructor(options: MicrovmSnapshotsOptions) {
    this.#o = options;
  }

  mainTip(repo: string): Promise<string> {
    return this.#o.tips.mainTip(repo);
  }

  /** Everything a build bakes in besides main: the image's files (names and contents) and its build settings. */
  async definitionHash(_repo: string): Promise<string> {
    const files = await this.#o.imageFiles();
    const hash = createHash("sha256").update(JSON.stringify(this.#imageSettings()));
    for (const name of Object.keys(files).sort()) {
      const content = files[name]!;
      hash.update(`\0${name}\0${content.length}\0`).update(content);
    }
    return hash.digest("hex").slice(0, DEFINITION_HASH_CHARS);
  }

  async latestBuild(repo: string): Promise<SnapshotBuild | undefined> {
    const body = await this.#o.store.get(recordKey(repo));
    if (!body) return undefined;
    const record = JSON.parse(Buffer.from(body).toString("utf8")) as BuildRecord;
    const image = await this.#o.images.get(this.#arn(repo));
    const state = !image || /FAILED$/.test(image.state) ? "failed" : /ING$/.test(image.state) ? "building" : "ready";
    return { mainSha: record.mainSha, ...(record.definitionHash ? { definitionHash: record.definitionHash } : {}), startedAt: new Date(record.startedAt), state };
  }

  async build(repo: string): Promise<void> {
    const seed = await this.#o.seeds.fetchSeed({ repo, branch: "main" });
    const definitionHash = await this.definitionHash(repo);
    const files = { ...(await this.#o.imageFiles()), "repo.bundle": seed.bytes };
    const startedAt = (this.#o.now?.() ?? new Date()).toISOString();
    const key = `${SNAPSHOTS_PREFIX}${runnerImageName(repo)}/${seed.mainSha}-${startedAt.replace(/[^0-9]/g, "")}.zip`;
    await this.#o.store.put(key, zip(files, (name) => (/\.(sh|mjs)$/.test(name) ? 0o755 : 0o644)));
    const arn = this.#arn(repo);
    const exists = (await this.#o.images.get(arn)) !== undefined;
    await this.#o.images.build(
      {
        name: runnerImageName(repo),
        description: `Runner snapshot of ${repo}, main=${seed.mainSha}, definition=${definitionHash}`,
        buildRoleArn: this.#o.buildRoleArn,
        codeArtifact: { uri: this.#o.store.location(key) },
        ...this.#imageSettings(),
        ...(this.#o.logGroup ? { logging: { cloudWatch: { logGroup: this.#o.logGroup } } } : {}),
      },
      exists ? arn : undefined,
    );
    const record: BuildRecord = { mainSha: seed.mainSha, definitionHash, startedAt };
    await this.#o.store.put(recordKey(repo), JSON.stringify(record));
    await this.#deleteRetiredVersions(repo);
  }

  /** Deletes versions no Run can be using, so image storage stops growing with every build (#45). Never fails a build. */
  async #deleteRetiredVersions(repo: string): Promise<void> {
    const arn = this.#arn(repo);
    try {
      const [image, versions] = await Promise.all([this.#o.images.get(arn), this.#o.images.versions(arn)]);
      const retired = retiredImageVersions(versions, image?.latestActiveImageVersion, this.#o.now?.() ?? new Date()).slice(0, MAX_VERSION_DELETES_PER_BUILD);
      const deleted: string[] = [];
      for (const version of retired) {
        await this.#o.images.deleteVersion(arn, version);
        deleted.push(version);
      }
      if (deleted.length) console.log(JSON.stringify({ event: "snapshot-versions-deleted", repo, versions: deleted }));
    } catch (err) {
      console.warn(JSON.stringify({ event: "snapshot-versions-delete-failed", repo, error: err instanceof Error ? err.message : String(err) }));
    }
  }

  /** The snapshot new Runs start from: the image's latest active version, and main's commit it holds. */
  async current(repo: string): Promise<Snapshot | undefined> {
    const arn = this.#arn(repo);
    const version = (await this.#o.images.get(arn))?.latestActiveImageVersion;
    if (!version) return undefined;
    const mainSha = /main=([0-9a-f]{40})/.exec((await this.#o.images.versionDescription(arn, version)) ?? "")?.[1];
    return mainSha && SHA.test(mainSha) ? { imageVersion: version, mainSha } : undefined;
  }

  /** The build settings that shape the image itself, so part of its definition. */
  #imageSettings() {
    return {
      baseImageArn: `arn:${this.#o.env.partition ?? "aws"}:lambda:${this.#o.env.region}:aws:microvm-image:al2023-1`,
      // x86_64: agent-browser's Chrome has no linux-arm64 build (ADR-0005).
      cpuConfigurations: [{ architecture: "X86_64" as const }],
      resources: [{ minimumMemoryInMiB: this.#o.memoryMiB ?? 4096 }],
      // dockerd needs them (the spike, #2).
      additionalOsCapabilities: ["ALL" as const],
      hooks: {
        port: 9000,
        microvmHooks: { run: "ENABLED" as const, runTimeoutInSeconds: 30 },
        microvmImageHooks: { ready: "ENABLED" as const, readyTimeoutInSeconds: 1800, validate: "ENABLED" as const, validateTimeoutInSeconds: 900 },
      },
    };
  }

  #arn(repo: string): string {
    return runnerImageArn(repo, this.#o.env);
  }
}

function recordKey(repo: string): string {
  return `${SNAPSHOTS_PREFIX}${runnerImageName(repo)}/latest.json`;
}

/** The Runner image's files, read from a directory (runner/image, baked into the factory's Lambda image). */
export async function readImageFiles(dir: string): Promise<Record<string, Uint8Array>> {
  const { readdir, readFile } = await import("node:fs/promises");
  const names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  return Object.fromEntries(await Promise.all(names.map(async (n) => [n, new Uint8Array(await readFile(`${dir}/${n}`))] as const)));
}
