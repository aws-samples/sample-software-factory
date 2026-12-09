// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The MicroVM contract's Bedrock probe signs its own request (the Runner image has no AWS SDK). A wrong signature
// answers 403 just as a denied role does, so the signer is checked here against the SDK's own SigV4.
import { createHash, createHmac } from "node:crypto";
import { SignatureV4 } from "@smithy/signature-v4";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs script that runs inside the MicroVM, with no types
import { signedInvoke } from "../support/bedrock-probe.mjs";

class Sha256 {
  readonly #hash;
  constructor(secret?: Uint8Array | string) {
    this.#hash = secret ? createHmac("sha256", secret) : createHash("sha256");
  }
  update(data: Uint8Array | string) {
    this.#hash.update(data);
  }
  async digest() {
    return new Uint8Array(this.#hash.digest());
  }
}

describe("the MicroVM contract's Bedrock probe", () => {
  it("signs InvokeModel on an inference profile ARN exactly as the AWS SDK does", async () => {
    const creds = { AccessKeyId: "AKIDEXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", Token: "session-token" };
    const region = "us-west-2";
    const modelArn = "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123def456";
    const body = '{"max_tokens":1}';
    const amzDate = "20261203T230000Z";
    const ours = signedInvoke({ creds, region, modelArn, body, amzDate }) as { url: string; headers: Record<string, string> };

    const url = new URL(ours.url);
    const sdk = await new SignatureV4({
      service: "bedrock",
      region,
      credentials: { accessKeyId: creds.AccessKeyId, secretAccessKey: creds.SecretAccessKey, sessionToken: creds.Token },
      sha256: Sha256 as never,
      uriEscapePath: true,
      applyChecksum: false, // an optional signed header the probe doesn't send
    }).sign(
      { method: "POST", protocol: "https:", hostname: url.hostname, path: url.pathname, headers: { "content-type": "application/json", host: url.hostname }, body },
      { signingDate: new Date("2026-12-03T23:00:00Z") },
    );

    expect(url.pathname).toBe("/model/arn%3Aaws%3Abedrock%3Aus-west-2%3A123456789012%3Aapplication-inference-profile%2Fabc123def456/invoke");
    expect(ours.headers.authorization).toBe(sdk.headers.authorization);
  });
});
