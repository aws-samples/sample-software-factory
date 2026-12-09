// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Where Runs leave what they produce (start requests, results, git bundles), outside the Runner.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GetObjectCommand, NoSuchKey, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";

export interface ArtifactStore {
  put(key: string, body: Uint8Array | string): Promise<void>;
  /** The object at `key`, or undefined if there is none. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** The location string other components use to refer to `key` (e.g. a Bundle's `location`). */
  location(key: string): string;
  /** Reads a location this store produced. Rejects locations outside the store. */
  readLocation(location: string): Promise<Uint8Array>;
}

/** Run artifacts live under this prefix; nothing else in the bucket is reachable through a location. */
export const RUNS_PREFIX = "runs/";

export function runKey(runId: string, name: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error(`invalid Run ID ${JSON.stringify(runId)}`);
  return `${RUNS_PREFIX}${runId}/${name}`;
}

export class S3ArtifactStore implements ArtifactStore {
  readonly #s3: S3Client;
  readonly #bucket: string;

  constructor(options: { client: S3Client; bucket: string }) {
    this.#s3 = options.client;
    this.#bucket = options.bucket;
  }

  async put(key: string, body: Uint8Array | string): Promise<void> {
    await this.#s3.send(new PutObjectCommand({ Bucket: this.#bucket, Key: key, Body: body }));
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      const out = await this.#s3.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }));
      return out.Body ? await out.Body.transformToByteArray() : new Uint8Array();
    } catch (err) {
      if (err instanceof NoSuchKey || (err instanceof Error && err.name === "NoSuchKey")) return undefined;
      throw err;
    }
  }

  location(key: string): string {
    return `s3://${this.#bucket}/${key}`;
  }

  async readLocation(location: string): Promise<Uint8Array> {
    const prefix = `s3://${this.#bucket}/`;
    const key = location.startsWith(prefix) ? location.slice(prefix.length) : undefined;
    if (key === undefined || !key.startsWith(RUNS_PREFIX) || key.includes("..")) throw new Error(`location outside the artifact store: ${location}`);
    const body = await this.get(key);
    if (!body) throw new Error(`no artifact at ${location}`);
    return body;
  }
}

/** A local directory, for tests and local contract runs. */
export class DirectoryArtifactStore implements ArtifactStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  async put(key: string, body: Uint8Array | string): Promise<void> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.#path(key)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  location(key: string): string {
    return pathToFileURL(this.#path(key)).href;
  }

  async readLocation(location: string): Promise<Uint8Array> {
    const path = location.startsWith("file:") ? fileURLToPath(location) : undefined;
    if (path === undefined || !path.startsWith(this.#root + "/")) throw new Error(`location outside the artifact store: ${location}`);
    return new Uint8Array(await readFile(path));
  }

  #path(key: string): string {
    const path = resolve(join(this.#root, key));
    if (!path.startsWith(this.#root + "/")) throw new Error(`key outside the artifact store: ${key}`);
    return path;
  }
}
