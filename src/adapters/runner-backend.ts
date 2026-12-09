// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner as the Run workflow drives it: the thin interface behind the Runner port (start from a snapshot, exec,
// fetch commits, terminate), so the stub Runner and the Lambda MicroVM Runner are interchangeable. The workflow calls
// `start`, then `check` until it reports done, then `collect`, then hands the Run back to the core, which reads the
// Run's results through the WorkflowRunner. Every call names only the Run; everything else is in its artifacts.
//
// Outcomes are observed from outside the Runner (#3 security review, finding 5): `check` and `collect` run in the
// factory, never in the Runner, and nothing in the Runner can conclude a Run. A Runner can only fail one, by failing to
// deliver what its Task asks for.
import type { ArtifactStore } from "./artifacts.js";
import { runStubRunner } from "./stub-runner.js";

/** Whether the Run's work has finished, as the factory sees it from outside the Runner. */
export interface RunnerProgress {
  readonly done: boolean;
}

export interface RunnerBackend {
  /** Starts the Run's Runner from its start request and seed (already in the Run's artifacts). */
  start(runId: string): Promise<void>;
  /** Observes the Run from outside. Throws if the Run has failed or run out of time. */
  check(runId: string): Promise<RunnerProgress>;
  /** Writes the Run's result artifact from what the factory observed, once `check` reports done. */
  collect(runId: string): Promise<void>;
  /** Stops the Run's Runner. Idempotent, and harmless on a Run that never started or already ended. */
  terminate(runId: string): Promise<void>;
}

/** The stub Runner behind the same interface: it does all its work in `start`, in the factory's own process. */
export class StubRunnerBackend implements RunnerBackend {
  readonly #artifacts: ArtifactStore;
  readonly #now: (() => Date) | undefined;

  constructor(options: { artifacts: ArtifactStore; now?: () => Date }) {
    this.#artifacts = options.artifacts;
    this.#now = options.now;
  }

  async start(runId: string): Promise<void> {
    await runStubRunner(runId, { artifacts: this.#artifacts, ...(this.#now ? { now: this.#now } : {}) });
  }

  async check(_runId: string): Promise<RunnerProgress> {
    return { done: true };
  }

  async collect(_runId: string): Promise<void> {}

  async terminate(_runId: string): Promise<void> {}
}
