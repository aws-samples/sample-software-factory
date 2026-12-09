// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Short-lived URLs for exactly one artifact key, generated outside the Runner. They are how a Runner reads its seed
// and hands back its bundle, so its execution role needs no S3 access at all (#3 security review, finding 6).
import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { RUNS_PREFIX } from "./artifacts.js";

export interface PresignedUrls {
  /** A URL that reads `key` until `ttlSeconds` from now. */
  get(key: string, ttlSeconds: number): Promise<string>;
  /** A URL that writes `key`, and only `key`, until `ttlSeconds` from now. */
  put(key: string, ttlSeconds: number): Promise<string>;
}

/** The longest a Runner's URL may live. */
export const MAX_URL_TTL_SECONDS = 15 * 60;

function checkKey(key: string, ttlSeconds: number): void {
  if (!key.startsWith(RUNS_PREFIX) || key.includes("..")) throw new Error(`no presigned URL outside ${RUNS_PREFIX}: ${key}`);
  if (!(ttlSeconds > 0 && ttlSeconds <= MAX_URL_TTL_SECONDS)) throw new Error(`presigned URLs live at most ${MAX_URL_TTL_SECONDS} s`);
}

export class S3PresignedUrls implements PresignedUrls {
  readonly #s3: S3Client;
  readonly #bucket: string;

  constructor(options: { client: S3Client; bucket: string }) {
    this.#s3 = options.client;
    this.#bucket = options.bucket;
  }

  async get(key: string, ttlSeconds: number): Promise<string> {
    checkKey(key, ttlSeconds);
    return getSignedUrl(this.#s3, new GetObjectCommand({ Bucket: this.#bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  async put(key: string, ttlSeconds: number): Promise<string> {
    checkKey(key, ttlSeconds);
    return getSignedUrl(this.#s3, new PutObjectCommand({ Bucket: this.#bucket, Key: key }), { expiresIn: ttlSeconds });
  }
}
