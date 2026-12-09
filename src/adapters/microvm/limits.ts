// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// How long a Run may last. Lambda MicroVMs end at 8 hours, suspended time included, so every bound here sits well
// under that (ADR-0005), and each backs up the one before it:
// 1. the Run budget: the workflow's check step fails a Run that is still going after it, and terminates its MicroVM;
// 2. the MicroVM's own maximum duration, enforced by the platform even if the factory is down;
// 3. the Run workflow's timeout, after which the sweep reclaims the Run (its heartbeats stop).
import type { AgentTask } from "../../core/index.js";

/** Lambda MicroVMs' hard cap on a MicroVM's life, suspended time included. */
export const MICROVM_HARD_CAP_SECONDS = 8 * 3600;
/** The Run budget. */
export const RUN_BUDGET_SECONDS = 2 * 3600;
/**
 * How long a Run may wait for its Runner to report ready. A MicroVM restores from its snapshot in seconds, so a Runner
 * still not ready after this never will be (agentd without its job token, say), and shouldn't hold a slot all budget.
 */
export const RUNNER_BOOT_TIMEOUT_SECONDS = 5 * 60;
/** The MicroVM's maximumDurationInSeconds. */
export const MICROVM_MAX_DURATION_SECONDS = RUN_BUDGET_SECONDS + 30 * 60;
/** The Run workflow's TimeoutSeconds. */
export const RUN_WORKFLOW_TIMEOUT_SECONDS = MICROVM_MAX_DURATION_SECONDS + 30 * 60;
/**
 * The MicroVM's idle policy. The workflow polls it every RUN_POLL_SECONDS, so a live Run never idles; an idle one is
 * suspended, and a suspended one terminated, long before its maximum duration.
 */
export const IDLE_POLICY = { maxIdleDurationSeconds: 15 * 60, suspendedDurationSeconds: 15 * 60, autoResumeEnabled: false } as const;
/** How often the Run workflow checks on a Runner (and records a heartbeat for it, from outside). */
export const RUN_POLL_SECONDS = 30;
/**
 * How long one check may stay to watch the Runner boot, or a job that check itself started, before it hands back to
 * the workflow's wait (#23). Booting and the factory's own jobs (prepare, deliver, report) take seconds, so a check
 * runs them back to back instead of paying a RUN_POLL_SECONDS wait for each. A job that was already running when the
 * check began (the agent, or a long Check recipe) is looked at once, as before. Well inside the check step's and the
 * runner Lambda's 5-minute timeouts.
 */
export const CHECK_SETTLE_SECONDS = 20;
/**
 * How long after starting a job the factory treats agentd's not knowing it (a 404, or a 502 or 503 from the MicroVM's
 * ingress) as "not seen yet" rather than failing the Run (#32). In load test b3 a check that looked a second after
 * starting a job got a 502 for it. Past this, a job agentd still can't show fails the Run.
 */
export const AGENTD_JOB_GRACE_SECONDS = 30;
/** How often a check looks again while it settles. */
export const CHECK_SETTLE_INTERVAL_MS = 1000;
/** How long a Runner's presigned URLs last. */
export const RUNNER_URL_TTL_SECONDS = 10 * 60;

/**
 * Each agent Run's bounds inside the Run budget (#1, story 36): Claude Code's turn limit (`--max-turns`), and how long
 * its agentd job may run before agentd kills it. Either one ending the agent fails the Run. Tasks that only read and
 * judge get fewer turns and less time than the ones that write code.
 */
export const AGENT_RUN_LIMITS = {
  explore: { maxTurns: 60, timeoutSeconds: 30 * 60 },
  review: { maxTurns: 60, timeoutSeconds: 30 * 60 },
  implement: { maxTurns: 200, timeoutSeconds: 90 * 60 },
  rework: { maxTurns: 150, timeoutSeconds: 90 * 60 },
} as const satisfies Readonly<Record<AgentTask, { readonly maxTurns: number; readonly timeoutSeconds: number }>>;
