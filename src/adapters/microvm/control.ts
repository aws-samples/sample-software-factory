// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Lambda MicroVMs control plane, as the Runner uses it. A thin seam over the SDK so tests can stand in for it.
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
  type LambdaMicrovmsClient,
  type RunMicrovmRequest,
} from "@aws-sdk/client-lambda-microvms";

export type { RunMicrovmRequest };

export interface MicrovmStatus {
  readonly state: string;
  readonly endpoint: string;
  readonly stateReason?: string;
}

export interface MicrovmControl {
  run(req: RunMicrovmRequest): Promise<{ microvmId: string; endpoint: string }>;
  get(microvmId: string): Promise<MicrovmStatus>;
  /** A JWE token for the MicroVM's endpoint, valid for `port` only. */
  authToken(microvmId: string, port: number, minutes: number): Promise<string>;
  terminate(microvmId: string): Promise<void>;
}

export class SdkMicrovmControl implements MicrovmControl {
  readonly #client: LambdaMicrovmsClient;

  constructor(client: LambdaMicrovmsClient) {
    this.#client = client;
  }

  async run(req: RunMicrovmRequest): Promise<{ microvmId: string; endpoint: string }> {
    const out = await this.#client.send(new RunMicrovmCommand(req));
    if (!out.microvmId || !out.endpoint) throw new Error("RunMicrovm returned no MicroVM");
    return { microvmId: out.microvmId, endpoint: out.endpoint };
  }

  async get(microvmId: string): Promise<MicrovmStatus> {
    const out = await this.#client.send(new GetMicrovmCommand({ microvmIdentifier: microvmId }));
    return { state: String(out.state), endpoint: out.endpoint ?? "", ...(out.stateReason ? { stateReason: out.stateReason } : {}) };
  }

  async authToken(microvmId: string, port: number, minutes: number): Promise<string> {
    const out = await this.#client.send(new CreateMicrovmAuthTokenCommand({ microvmIdentifier: microvmId, expirationInMinutes: minutes, allowedPorts: [{ port }] }));
    const token = out.authToken?.["X-aws-proxy-auth"];
    if (!token) throw new Error("CreateMicrovmAuthToken returned no token");
    return token;
  }

  async terminate(microvmId: string): Promise<void> {
    try {
      await this.#client.send(new TerminateMicrovmCommand({ microvmIdentifier: microvmId }));
    } catch (err) {
      // Already gone is what terminate wants.
      if (err instanceof Error && (err.name === "ResourceNotFoundException" || err.name === "ConflictException")) return;
      throw err;
    }
  }
}
