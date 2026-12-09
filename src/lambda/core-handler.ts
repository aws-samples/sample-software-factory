// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The factory core's Lambda: hosts every core entry point. It is the token-minting Lambda, the only one whose role
// may read the GitHub App key: the core calls the GitHub port directly, with tokens scoped per step. Ports are built
// per invocation; the installation tokens are kept per instance (#26), in memory. The handler returns nothing sensitive.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { LambdaMicrovmsClient } from "@aws-sdk/client-lambda-microvms";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { S3ArtifactStore } from "../adapters/artifacts.js";
import { DynamoDbLedger } from "../adapters/dynamodb-ledger.js";
import { logRunOutcomes } from "../adapters/run-outcome-log.js";
import { GitHubAppAdapter } from "../adapters/github-app/github-app-adapter.js";
import { InstallationTokens, RATE_LIMITED_ERROR } from "../adapters/github-app/installation-tokens.js";
import { ListingCache } from "../adapters/github-app/listing-cache.js";
import { SeedCache } from "../adapters/github-app/seed-cache.js";
import { isWriteDeferred, pacedGitHub } from "../adapters/github-app/paced-github.js";
import { secretsManagerPrivateKey } from "../adapters/github-app/secrets-manager-key.js";
import { SdkMicrovmControl } from "../adapters/microvm/control.js";
import { terminateMicrovmRun } from "../adapters/microvm/microvm-runner.js";
import { MicrovmSnapshots, readImageFiles, SdkMicrovmImages } from "../adapters/microvm/snapshots.js";
import { EVENT_SOURCE, WorkflowRunner, type EventPublisher } from "../adapters/workflow-runner.js";
import { TARGET_REPOS } from "../config/target-repos.js";
import {
  createFactoryCore,
  createSnapshotScheduler,
  DEFAULT_HOURLY_WRITE_BUDGET,
  parseTargetRepoList,
  POLL_EVENT,
  QUEUE_AGE_EVENT,
  WRITE_BUDGET_EVENT,
  type FactoryCore,
  type SnapshotScheduler,
  type WriteBudgetReport,
} from "../core/index.js";

export type CoreEvent =
  | { readonly action: "poll" }
  | { readonly action: "sweep" }
  | { readonly action: "snapshotTick" }
  | { readonly action: "runFinished" | "runFailed" | "runHeartbeat"; readonly runId: string };

/** Where the Lambda image keeps runner/image, the Runner snapshot's files. */
const RUNNER_IMAGE_DIR = `${process.env.LAMBDA_TASK_ROOT ?? "."}/runner-image`;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const dynamodb = new DynamoDBClient({});
const s3 = new S3Client({});
const events = new EventBridgeClient({});
const secrets = new SecretsManagerClient({});
const microvms = new LambdaMicrovmsClient({});

function eventBus(busName: string): EventPublisher {
  return {
    async publish(detailType, detail) {
      const out = await events.send(new PutEventsCommand({ Entries: [{ EventBusName: busName, Source: EVENT_SOURCE, DetailType: detailType, Detail: JSON.stringify(detail) }] }));
      if (out.FailedEntryCount) throw new Error(`PutEvents failed: ${out.Entries?.[0]?.ErrorCode ?? "unknown"}`);
    },
  };
}

// One per Lambda instance, so warm invocations reuse its installation IDs and its tokens until shortly before they
// expire (#26). It holds the App key and tokens in memory only.
let installationTokens: InstallationTokens | undefined;
// Likewise the activity listings' last ETags and pages, so a warm instance's polls are conditional (#35).
const listings = new ListingCache();
// And a bare repo per Target repo in /tmp, so a warm instance's seed fetches pull only what is new (#42).
const seedCache = new SeedCache();

function buildAdapters() {
  const artifacts = new S3ArtifactStore({ client: s3, bucket: required("ARTIFACTS_BUCKET") });
  const tokens = (installationTokens ??= new InstallationTokens({ appId: required("GITHUB_APP_ID"), privateKey: secretsManagerPrivateKey(secrets, required("GITHUB_APP_KEY_SECRET_ID")) }));
  // Every GitHub request is logged as one object, as the Run outcomes are, for the load test's write counts (#19).
  const github = new GitHubAppAdapter({ tokens, repos: targetRepos(), bundles: artifacts, listings, seedCache, onCall: (call) => console.log(call) });
  const snapshots = new MicrovmSnapshots({
    seeds: github,
    tips: github,
    store: artifacts,
    images: new SdkMicrovmImages(microvms),
    imageFiles: () => readImageFiles(RUNNER_IMAGE_DIR),
    env: { region: required("AWS_REGION"), account: required("ACCOUNT_ID") },
    buildRoleArn: required("SNAPSHOT_BUILD_ROLE_ARN"),
    logGroup: required("SNAPSHOT_BUILD_LOG_GROUP"),
  });
  return { artifacts, github, snapshots };
}

function buildSnapshotScheduler(): SnapshotScheduler {
  const { snapshots } = buildAdapters();
  return createSnapshotScheduler({ snapshots, clock: { now: () => new Date() } }, { repos: targetRepos() });
}

/**
 * The repos this deployment works on, from the stack's `TargetRepo` parameter (#40): each is polled, snapshotted and
 * merged on its own. Whether one is Autonomous, and its share of slots, come from the registry, not from here.
 */
function targetRepos(): readonly string[] {
  return parseTargetRepoList(required("TARGET_REPOS"));
}

/** GitHub writes an hour the factory keeps under (ADR-0011): admission and the paced writer use the same budget. */
function hourlyWriteBudget(): number {
  const value = Number(process.env.GITHUB_HOURLY_WRITE_BUDGET ?? DEFAULT_HOURLY_WRITE_BUDGET);
  if (!Number.isInteger(value) || value <= 0) throw new Error("GITHUB_HOURLY_WRITE_BUDGET must be a positive integer");
  return value;
}

/** The global cap on concurrent Runs, when the deploy set one (`-c maxConcurrentRuns`); otherwise the core's default. */
function maxConcurrentRuns(): { maxConcurrentRuns?: number } {
  const raw = process.env.MAX_CONCURRENT_RUNS;
  if (raw === undefined) return {};
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error("MAX_CONCURRENT_RUNS must be a positive integer");
  return { maxConcurrentRuns: value };
}

function buildCore(action: CoreEvent["action"]): FactoryCore {
  const { artifacts, github, snapshots } = buildAdapters();
  const control = new SdkMicrovmControl(microvms);
  const budget = hourlyWriteBudget();
  // One item per GitHub App identity paces every core Lambda's writes (ADR-0011).
  const dynamoLedger = new DynamoDbLedger({ client: dynamodb, tableName: required("LEDGER_TABLE"), githubAppId: required("GITHUB_APP_ID") });
  const clock = { now: () => new Date() };
  // Only runFinished may defer its first write: nothing is written or recorded before it, so the workflow can retry it.
  const paced = pacedGitHub(github, { ledger: dynamoLedger, clock, deferFirstWrite: action === "runFinished", hourlyBudget: budget, log: (entry) => console.log(entry) });
  return createFactoryCore(
    {
      github: paced,
      runner: new WorkflowRunner({
        artifacts,
        events: eventBus(required("EVENT_BUS_NAME")),
        seeds: github,
        snapshots,
        // Swept and failed Runs' MicroVMs are terminated by the core too, not left to their maximum duration.
        terminate: (runId) => terminateMicrovmRun(artifacts, control, runId),
      }),
      // Each recorded outcome is also logged: the failed- and stuck-Run alarms count these entries.
      ledger: logRunOutcomes(dynamoLedger),
      clock,
    },
    // Baked into the image from this repo, never read from the environment: no deploy-time setting makes a repo Autonomous.
    { targets: TARGET_REPOS, hourlyWriteBudget: budget, ...maxConcurrentRuns() },
  );
}

export async function handler(event: CoreEvent): Promise<{ ok: true }> {
  console.log(JSON.stringify({ action: event.action, ...("runId" in event ? { runId: event.runId } : {}) }));
  if (event.action === "snapshotTick") {
    await buildSnapshotScheduler().tick();
    return { ok: true };
  }
  const core = buildCore(event.action);
  switch (event.action) {
    case "poll": {
      // One object, so it lands as the log entry's `message` object; the stalled-intake alarm counts these (ADR-0007).
      const summary = await core.poll();
      console.log({ event: POLL_EVENT, from: summary.from.toISOString(), next: summary.next.toISOString(), events: summary.events, handled: summary.handled, caughtUp: summary.caughtUp, ...(summary.cutAt ? { cutAt: summary.cutAt.toISOString() } : {}) });
      if (summary.writeBudget) logWriteBudget("poll", summary.writeBudget);
      break;
    }
    case "sweep": {
      // One object per Task with queued Runs; the starved-queue alarm reads the implement and explore ones (ADR-0009).
      const { queueAges, writeBudget, afterOutcome, stranded } = await core.sweep();
      for (const age of queueAges) console.log({ event: QUEUE_AGE_EVENT, task: age.task, queued: age.queued, oldestWaitMinutes: Math.round(age.oldestWaitMs / 60_000) });
      if (writeBudget) logWriteBudget("sweep", writeBudget);
      // One object per Run found with its outcome recorded: the load report and the failed-Run alarm read these (#34, #43).
      for (const entry of afterOutcome ?? []) console.log(entry);
      // One object per stranded Ticket: the stranded-Ticket alarm counts these (#38).
      for (const entry of stranded ?? []) console.log(entry);
      break;
    }
    case "runFinished":
      try {
        await core.runFinished({ runId: event.runId });
      } catch (err) {
        // A deferred or rate-limited write: the Run workflow retries runFinished (ADR-0011). Meanwhile the Run is alive,
        // waiting on GitHub rather than stuck, so it heartbeats and the sweep leaves it be.
        if (isRetriedByWorkflow(err)) await core.runHeartbeat({ runId: event.runId });
        throw err;
      }
      break;
    case "runFailed": {
      // The Run's outcome was recorded before its workflow failed: one object, for the load report and the failed-Run alarm (#34, #43).
      const { afterOutcome } = await core.runFailed({ runId: event.runId });
      if (afterOutcome) console.log(afterOutcome);
      break;
    }
    case "runHeartbeat":
      // From the Run workflow, after it saw the Runner alive from outside. A heartbeat only keeps a Run alive.
      await core.runHeartbeat({ runId: event.runId });
      break;
    default:
      throw new Error(`unknown action ${JSON.stringify((event as { action?: unknown }).action)}`);
  }
  return { ok: true };
}

/**
 * The errors the Run workflow retries runFinished on for up to an hour (ADR-0011), so the Run heartbeats meanwhile.
 * A transient error (GitHubTransientError) is retried too, but for seconds, well inside the heartbeat timeout (ADR-0014).
 */
function isRetriedByWorkflow(err: unknown): boolean {
  return isWriteDeferred(err) || (err instanceof Error && err.name === RATE_LIMITED_ERROR);
}

/** One object per poll and sweep, with the write budget it saw (ADR-0011). */
function logWriteBudget(by: "poll" | "sweep", budget: WriteBudgetReport): void {
  console.log({
    event: WRITE_BUDGET_EVENT,
    by,
    hourlyBudget: budget.hourlyBudget,
    usedLastHour: Math.round(budget.usedLastHour),
    remaining: Math.round(budget.remaining),
    reserved: budget.reserved,
    admitting: budget.admitting,
    newWorkQueued: budget.newWorkQueued,
  });
}
