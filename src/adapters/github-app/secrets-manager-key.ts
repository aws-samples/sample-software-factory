// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Loads the GitHub App's PEM private key from Secrets Manager. Only the token-minting Lambda's role may call this
// (IAM grant plus the secret's resource policy). The key stays in the Lambda instance's memory; it is never logged,
// returned from a handler, or written to the environment.
import { GetSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

export function secretsManagerPrivateKey(client: SecretsManagerClient, secretId: string): () => Promise<string> {
  return async () => {
    const out = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    const pem = out.SecretString;
    if (!pem || !pem.includes("PRIVATE KEY")) throw new Error(`secret ${secretId} holds no PEM private key`);
    return pem;
  };
}
