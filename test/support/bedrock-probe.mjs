// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Runs inside a Runner MicroVM (Node only: the image has no AWS CLI or SDK). Calls Bedrock InvokeModel once, with
// the MicroVM execution role's credentials, on the inference profile in MODEL_ARN, asking for a single token.
// Prints one JSON line: {"status": <HTTP status>, "error": <error type, if any>, "address": <bedrock-runtime's IP>}.
// Credentials come the way Claude Code's SDK finds them: the container credential endpoint if one is set, else IMDSv2.
import { createHash, createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";

const region = process.env.AWS_REGION ?? "us-west-2";
const modelArn = process.env.MODEL_ARN;
const host = `bedrock-runtime.${region}.amazonaws.com`;

async function credentials() {
  const full = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const relative = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (full || relative) {
    const tokenFile = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
    const token = tokenFile ? readFileSync(tokenFile, "utf8").trim() : process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const res = await fetch(full ?? `http://169.254.170.2${relative}`, token ? { headers: { Authorization: token } } : {});
    return res.json();
  }
  const imds = "http://169.254.169.254/latest";
  const token = await (await fetch(`${imds}/api/token`, { method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" } })).text();
  const headers = { "X-aws-ec2-metadata-token": token };
  const role = (await (await fetch(`${imds}/meta-data/iam/security-credentials/`, { headers })).text()).trim().split("\n")[0];
  return (await fetch(`${imds}/meta-data/iam/security-credentials/${role}`, { headers })).json();
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (key, s) => createHmac("sha256", key).update(s).digest();
// SigV4's canonical URI escapes each path segment again (every service but S3 does this).
const escape = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The signed InvokeModel request (SigV4, service "bedrock"), for `creds` at `amzDate` (YYYYMMDDTHHMMSSZ). */
export function signedInvoke({ creds, region, modelArn, body, amzDate }) {
  const host = `bedrock-runtime.${region}.amazonaws.com`;
  const path = `/model/${escape(modelArn)}/invoke`;
  const day = amzDate.slice(0, 8);
  const signed = { "content-type": "application/json", host, "x-amz-date": amzDate, ...(creds.Token ? { "x-amz-security-token": creds.Token } : {}) };
  const names = Object.keys(signed).sort();
  const canonical = ["POST", path.split("/").map(escape).join("/"), "", ...names.map((n) => `${n}:${signed[n]}`), "", names.join(";"), sha256(body)].join("\n");
  const scope = `${day}/${region}/bedrock/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = [day, region, "bedrock", "aws4_request"].reduce(hmac, `AWS4${creds.SecretAccessKey}`);
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${creds.AccessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return { url: `https://${host}${path}`, headers: { ...signed, authorization } };
}

async function main() {
  const address = (await lookup(host).catch(() => ({ address: "unresolved" }))).address;
  if (!modelArn) return { status: 0, error: "no MODEL_ARN", address };
  const creds = await credentials().catch((e) => ({ error: String(e) }));
  if (!creds.AccessKeyId) return { status: 0, error: `no credentials: ${creds.error ?? JSON.stringify(creds).slice(0, 200)}`, address };

  const body = JSON.stringify({ anthropic_version: "bedrock-2023-05-31", max_tokens: 1, messages: [{ role: "user", content: "Say OK." }] });
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const { url, headers } = signedInvoke({ creds, region, modelArn, body, amzDate });
  const res = await fetch(url, { method: "POST", body, headers, signal: AbortSignal.timeout(30_000) });
  const error = res.ok ? undefined : (res.headers.get("x-amzn-errortype") ?? "").split(":")[0] || (await res.text()).slice(0, 200);
  return { status: res.status, ...(error ? { error } : {}), address };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .catch((e) => ({ status: 0, error: String(e) }))
    .then((r) => console.log(JSON.stringify(r)));
}
