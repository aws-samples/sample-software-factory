// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The paced writer (#27, ADR-0011): wraps the GitHub port so every write step reserves a send time in the Ledger
// first, across every concurrent core Lambda, and sends no sooner. Reads pass straight through. Writes go out at most
// one a second (GitHub asks for that, and it keeps them to 60 a minute, under its 80), and the writes that can wait
// stay under the hourly budget. A rate limit GitHub answers with, seen by any Lambda, pushes the shared next send time
// out, so every Lambda backs off at once.
//
// Waits are short or not taken. A Lambda is billed while it sleeps, and its timeout is 5 minutes, so:
// - The first write of a runFinished is *deferrable*. Nothing has been written or recorded yet at that point (each
//   Task's end makes its first GitHub write before any Ledger change), so it is safe to repeat. If its wait would be
//   over `maxDeferrableWaitMs`, or the hourly budget has no room, it throws GitHubWriteDeferred and the Run workflow
//   retries runFinished later.
// - Every other write waits its turn: the rest of a runFinished (repeating it would repeat writes already made), and
//   every write a poll, sweep or runFailed makes (each comes after a Ledger change it can't take back, such as an
//   Escalation's comment after the Run is recorded). These ignore the hourly budget, which admission keeps them
//   under, and give up only past `maxWaitMs`.
import type { ClockPort, GitHubPort, LedgerPort, WriteReservation } from "../../core/ports.js";
import { DEFAULT_HOURLY_WRITE_BUDGET, DEFAULT_WRITE_SPACING_MS } from "../../core/write-budget.js";
import { STEP_PERMISSIONS } from "./github-app-adapter.js";
import { GitHubRateLimitedError } from "./installation-tokens.js";

/** The error a deferred write throws. The Run workflow retries runFinished on exactly this name. */
export const WRITE_DEFERRED_ERROR = "GitHubWriteDeferred";

/** A write that waited for no send slot: nothing was sent, and the caller should try again from the start later. */
export class GitHubWriteDeferred extends Error {
  constructor(
    readonly step: string,
    readonly reason: "backlog" | "hourly-budget" | "rate-limited",
    readonly retryAt: Date,
  ) {
    super(`GitHub write ${step} deferred (${reason}) until ${retryAt.toISOString()}`);
    this.name = WRITE_DEFERRED_ERROR;
  }
}

export function isWriteDeferred(err: unknown): err is GitHubWriteDeferred {
  return err instanceof Error && err.name === WRITE_DEFERRED_ERROR;
}

/** The pacer's log entries, one object each (ADR-0011): a write that waited, one deferred, and GitHub pushing back. */
export const WRITE_PACED_EVENT = "write-paced";
export const WRITE_DEFERRED_EVENT = "write-deferred";
export const WRITE_PUSHBACK_EVENT = "write-pushback";

export type PacerLogEntry =
  | { readonly event: typeof WRITE_PACED_EVENT; readonly step: string; readonly waitMs: number }
  | { readonly event: typeof WRITE_DEFERRED_EVENT; readonly step: string; readonly reason: GitHubWriteDeferred["reason"]; readonly retryAt: string }
  | { readonly event: typeof WRITE_PUSHBACK_EVENT; readonly step: string; readonly status: number; readonly until: string };

/** A deferrable write waits at most this long; longer, and it is deferred rather than sleep in Lambda. */
export const MAX_DEFERRABLE_WAIT_MS = 20_000;
/** A write that can't be deferred waits at most this long, well inside the core Lambda's 5-minute timeout. */
export const MAX_WAIT_MS = 120_000;
/** How many times a write GitHub refused for a rate limit is sent again, once its new send time comes. */
const RATE_LIMIT_RETRIES = 2;

export interface PacerOptions {
  readonly ledger: Pick<LedgerPort, "reserveWrite" | "pushBackWrites">;
  readonly clock: ClockPort;
  /** Whether this invocation's first write may be deferred: true only for runFinished. */
  readonly deferFirstWrite: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly spacingMs?: number;
  readonly hourlyBudget?: number;
  readonly maxDeferrableWaitMs?: number;
  readonly maxWaitMs?: number;
  readonly log?: (entry: PacerLogEntry) => void;
}

/** The port steps that write (any `write` permission): the ones the pacer holds to a send time. */
export const WRITE_STEPS: ReadonlySet<string> = new Set(
  Object.entries(STEP_PERMISSIONS)
    .filter(([, permissions]) => Object.values(permissions).includes("write"))
    .map(([step]) => step),
);

/** The GitHub port, with every write paced through the Ledger. Build one per core invocation. */
export function pacedGitHub(inner: GitHubPort, options: PacerOptions): GitHubPort {
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const spacingMs = options.spacingMs ?? DEFAULT_WRITE_SPACING_MS;
  const hourlyBudget = options.hourlyBudget ?? DEFAULT_HOURLY_WRITE_BUDGET;
  const maxDeferrableWaitMs = options.maxDeferrableWaitMs ?? MAX_DEFERRABLE_WAIT_MS;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const log = (entry: PacerLogEntry) => {
    try {
      options.log?.(entry);
    } catch {
      // logging is best effort
    }
  };
  let wrote = false; // once a write has gone out, nothing in this invocation is deferrable any more

  const deferrable = () => options.deferFirstWrite && !wrote;

  async function reserve(step: string): Promise<void> {
    const canDefer = deferrable();
    const now = options.clock.now();
    const reservation: WriteReservation = await options.ledger.reserveWrite(now, {
      spacingMs,
      maxWaitMs: canDefer ? maxDeferrableWaitMs : maxWaitMs,
      ...(canDefer ? { hourlyBudget } : {}),
    });
    if (!reservation.reserved) {
      log({ event: WRITE_DEFERRED_EVENT, step, reason: reservation.reason, retryAt: reservation.retryAt.toISOString() });
      throw new GitHubWriteDeferred(step, reservation.reason, reservation.retryAt);
    }
    const waitMs = reservation.sendAt.getTime() - now.getTime();
    if (waitMs > 0) {
      log({ event: WRITE_PACED_EVENT, step, waitMs });
      await sleep(waitMs);
    }
  }

  async function write(step: string, send: () => Promise<unknown>): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      await reserve(step);
      try {
        const result = await send();
        wrote = true;
        return result;
      } catch (err) {
        if (!(err instanceof GitHubRateLimitedError)) {
          wrote = true; // it may have been written before it failed: never defer a repeat of it
          throw err;
        }
        // Nothing was written. Every caller waits from now on, this one included.
        log({ event: WRITE_PUSHBACK_EVENT, step, status: err.status, until: err.until.toISOString() });
        await options.ledger.pushBackWrites(err.until);
        if (deferrable()) {
          log({ event: WRITE_DEFERRED_EVENT, step, reason: "rate-limited", retryAt: err.until.toISOString() });
          throw new GitHubWriteDeferred(step, "rate-limited", err.until);
        }
        if (attempt >= RATE_LIMIT_RETRIES) throw err;
      }
    }
  }

  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      const call = (...args: unknown[]) => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      if (typeof prop !== "string" || !WRITE_STEPS.has(prop)) {
        // A read: never paced. A rate limit on it still pushes every caller's writes back.
        return async (...args: unknown[]) => {
          try {
            return await call(...args);
          } catch (err) {
            if (err instanceof GitHubRateLimitedError) {
              log({ event: WRITE_PUSHBACK_EVENT, step: prop.toString(), status: err.status, until: err.until.toISOString() });
              await options.ledger.pushBackWrites(err.until);
            }
            throw err;
          }
        };
      }
      return (...args: unknown[]) => write(prop, () => call(...args));
    },
  });
}
