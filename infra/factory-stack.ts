// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, CfnParameter, DefaultStackSynthesizer, Fn, Duration, RemovalPolicy, Size, Stack, Token, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as eventTargets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as schedulerTargets from "aws-cdk-lib/aws-scheduler-targets";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { RUN_POLL_SECONDS, RUN_WORKFLOW_TIMEOUT_SECONDS } from "../src/adapters/microvm/limits.js";
import { EVENT_SOURCE, RUN_STARTED } from "../src/adapters/workflow-runner.js";
import { RATE_LIMITED_ERROR, TRANSIENT_ERROR } from "../src/adapters/github-app/installation-tokens.js";
import { WRITE_DEFERRED_ERROR } from "../src/adapters/github-app/paced-github.js";
import { DEFAULT_HOURLY_WRITE_BUDGET } from "../src/core/write-budget.js";
import { OPERATIONAL_LOG_RETENTION, OperationalAlarms } from "./operational-alarms.js";
import { MicrovmRunnerInfra } from "./microvm-runner.js";

/** Created by a human outside this app (PEM stored as-is). Imported by name; never created or written here. */
export const GITHUB_APP_KEY_SECRET_NAME = "software-factory/github-app-private-key";

/** One `owner/name`, as CloudFormation's AllowedPattern takes it (the same rule as the core's REPO_PATTERN). */
const TARGET_REPO_PATTERN = "[A-Za-z0-9-]+/[A-Za-z0-9._-]+";
/**
 * The longest `TargetRepo` list. It becomes the core Lambda's TARGET_REPOS variable, and Lambda allows 4 KB of
 * variables in all, so this leaves room for the rest: about 30 repos of typical length.
 */
export const TARGET_REPOS_MAX_LENGTH = 1024;

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/**
 * The factory's AWS wiring, with no domain logic: the core decides everything, and this only delivers its entry points.
 * - EventBridge Scheduler invokes the core Lambda to poll GitHub (and to sweep crashed Runs).
 * - Starting a Run puts a "Run started" event on the factory bus, which starts one Run workflow execution.
 * - The Run workflow starts the Run's Lambda MicroVM Runner, checks on it from outside until it is done (recording a
 *   heartbeat each time it sees it alive), collects its results, then hands the Run back to the core; on any failure
 *   it asks the core to release the Run's Claim and slot. The sweep covers anything that dies even before that.
 * - Operational alarms (failed, stuck and blocked-egress Runs) go to one SNS topic; see OperationalAlarms.
 * Nothing listens outside the account: no API Gateway, no function URL, no public bucket.
 */
export class FactoryStack extends Stack {
  /** Named, so synthesizing the Runner's egress VPC needs no AZ lookup (and no AWS credentials). */
  override get availabilityZones(): string[] {
    return Token.isUnresolved(this.region) ? super.availabilityZones : ["a", "b", "c"].map((z) => `${this.region}${z}`);
  }

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // One repo, or several joined by commas (#40, ADR-0018). The name stays singular so a deployed stack keeps its value.
    const targetRepo = new CfnParameter(this, "TargetRepo", {
      type: "String",
      description:
        "The Target repos the factory works on, as owner/name on GitHub, joined by commas with no spaces. The factory's GitHub App must be installed on each. Private repos work: the factory fetches the repo for each Run with a read-only token, outside the Runner.",
      allowedPattern: `^${TARGET_REPO_PATTERN}(,${TARGET_REPO_PATTERN})*$`,
      maxLength: TARGET_REPOS_MAX_LENGTH,
    });
    const adminRoleArn = new CfnParameter(this, "AdminRoleArn", {
      type: "String",
      description: "The one IAM role, besides the token-minting Lambda's, allowed to read or manage the GitHub App key secret. Full ARN including any path.",
      allowedPattern: "^arn:aws[a-z-]*:iam::\\d{12}:role/.+$",
    });
    const appId = new CfnParameter(this, "GitHubAppId", { type: "String", allowedPattern: "^\\d+$", description: "The factory's GitHub App ID." });

    // --- state ---
    const ledger = new dynamodb.TableV2(this, "Ledger", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Runs read and write bundles through presigned URLs, so the access logs are the only record of who touched one (#47).
    // S3-managed encryption, since log delivery cannot write with a KMS key; no logging of its own, which would loop.
    const artifactAccessLogs = new s3.Bucket(this, "RunArtifactsAccessLogs", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(OPERATIONAL_LOG_RETENTION) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const artifacts = new s3.Bucket(this, "RunArtifacts", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        { prefix: "runs/", expiration: Duration.days(30) },
        { prefix: "snapshots/", expiration: Duration.days(7) },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Wired by hand rather than with serverAccessLogsBucket, which grants log delivery through ACLs unless a feature flag
    // is set; the log bucket's ACLs are disabled, so delivery gets a bucket policy scoped to this bucket and account.
    const accessLogPrefix = "run-artifacts/";
    artifactAccessLogs.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("logging.s3.amazonaws.com")],
        actions: ["s3:PutObject"],
        resources: [artifactAccessLogs.arnForObjects(`${accessLogPrefix}*`)],
        conditions: { ArnLike: { "aws:SourceArn": artifacts.bucketArn }, StringEquals: { "aws:SourceAccount": this.account } },
      }),
    );
    // The policy names this bucket, so it cannot also wait on the policy; CDK's own wiring has the same order.
    (artifacts.node.defaultChild as s3.CfnBucket).loggingConfiguration = { destinationBucketName: artifactAccessLogs.bucketName, logFilePrefix: accessLogPrefix };

    const bus = new events.EventBus(this, "Bus", { description: "Software factory: Runs started by the core (Triggers and Handoffs that won a Claim)." });

    const appKey = secretsmanager.Secret.fromSecretNameV2(this, "GitHubAppKey", GITHUB_APP_KEY_SECRET_NAME);

    // --- Lambdas: one image (it needs git), one entry point each ---
    const image = (cmd: string) => lambda.DockerImageCode.fromImageAsset(repoRoot, { file: "docker/lambda.Dockerfile", cmd: [cmd] });
    const logGroup = (name: string) => new logs.LogGroup(this, `${name}Logs`, { retention: OPERATIONAL_LOG_RETENTION, removalPolicy: RemovalPolicy.DESTROY });
    const coreLogs = logGroup("Core");

    // GitHub writes an hour the factory keeps under, per App (ADR-0011). `-c githubHourlyWriteBudget=N` overrides it; GitHub
    // documents 500, but load test a3 made about 1,000 in under an hour with no pushback, so a load test may raise it.
    const writeBudget = Number(this.node.tryGetContext("githubHourlyWriteBudget") ?? DEFAULT_HOURLY_WRITE_BUDGET);
    if (!Number.isInteger(writeBudget) || writeBudget <= 0 || writeBudget > 5_000) throw new Error("githubHourlyWriteBudget must be an integer from 1 to 5000");
    // The global cap on concurrent Runs. Unset, the core's default (10) applies; `-c maxConcurrentRuns=N` raises it for a load test (#29).
    const capContext = this.node.tryGetContext("maxConcurrentRuns") as string | number | undefined;
    const maxConcurrentRuns = capContext === undefined ? undefined : Number(capContext);
    if (maxConcurrentRuns !== undefined && (!Number.isInteger(maxConcurrentRuns) || maxConcurrentRuns <= 0 || maxConcurrentRuns > 100)) throw new Error("maxConcurrentRuns must be an integer from 1 to 100");

    const core = new lambda.DockerImageFunction(this, "CoreFunction", {
      description: "Factory core entry points (poll, sweep, runFinished, runFailed). The token-minting Lambda: the only reader of the GitHub App key.",
      code: image("core-handler.handler"),
      architecture: lambda.Architecture.X86_64,
      memorySize: 1024,
      timeout: Duration.minutes(5),
      // /tmp holds each Target repo's kept seed repo between invocations (#42): a 1.2 GB repo doesn't fit the default
      // 512 MB. Billed per GB-second only above 512 MB, a few cents a month at the core's invocation time.
      ephemeralStorageSize: Size.gibibytes(10),
      logGroup: coreLogs,
      loggingFormat: lambda.LoggingFormat.JSON, // the Run-outcome metric filter reads the core's log entries as JSON
      environment: {
        // Names and IDs only. No key material or token is ever put in the environment.
        LEDGER_TABLE: ledger.tableName,
        ARTIFACTS_BUCKET: artifacts.bucketName,
        EVENT_BUS_NAME: bus.eventBusName,
        TARGET_REPOS: targetRepo.valueAsString,
        GITHUB_APP_ID: appId.valueAsString,
        GITHUB_APP_KEY_SECRET_ID: GITHUB_APP_KEY_SECRET_NAME,
        GITHUB_HOURLY_WRITE_BUDGET: String(writeBudget),
        ...(maxConcurrentRuns === undefined ? {} : { MAX_CONCURRENT_RUNS: String(maxConcurrentRuns) }),
      },
    });

    // The Lambda MicroVM Runner (#12): egress VPC, execution roles, and the runner Lambda the Run workflow drives.
    // `cdk deploy -c agent=load-stub` deploys the load-test stub agent (#19) for one load test; leave it unset otherwise.
    const agent = this.node.tryGetContext("agent") as string | undefined;
    if (agent !== undefined && agent !== "stub" && agent !== "load-stub" && agent !== "claude-code") throw new Error(`unknown agent context ${agent}`);
    const runners = new MicrovmRunnerInfra(this, "Runner", { artifacts: artifacts as unknown as s3.IBucket, code: image("runner-handler.handler"), coreRole: core.role!, ...(agent ? { agent } : {}) });
    for (const [name, value] of Object.entries(runners.coreEnvironment)) core.addEnvironment(name, value);

    // --- the GitHub App key: one reader ---
    const coreRole = core.role!;
    coreRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["secretsmanager:GetSecretValue"], resources: [`${appKey.secretArn}-??????`] }),
    );
    const cfnExecRole = this.synthesizer instanceof DefaultStackSynthesizer ? Fn.sub(this.synthesizer.cloudFormationExecutionRoleArn) : undefined;
    new secretsmanager.CfnResourcePolicy(this, "GitHubAppKeyPolicy", {
      secretId: appKey.secretArn,
      blockPublicPolicy: true,
      resourcePolicy: {
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "OnlyTheTokenMinterAndAdminReadTheKey",
            Effect: "Deny",
            Principal: { AWS: "*" },
            Action: ["secretsmanager:GetSecretValue"],
            Resource: "*",
            Condition: { ArnNotEquals: { "aws:PrincipalArn": [coreRole.roleArn, adminRoleArn.valueAsString] } },
          },
          {
            Sid: "OnlyTheAdminManagesTheKey",
            Effect: "Deny",
            Principal: { AWS: "*" },
            NotAction: ["secretsmanager:GetSecretValue"],
            Resource: "*",
            // CloudFormation's execution role must still manage this policy, or the stack could never update it.
            Condition: { ArnNotEquals: { "aws:PrincipalArn": [adminRoleArn.valueAsString, ...(cfnExecRole ? [cfnExecRole] : [])] } },
          },
        ],
      },
    });

    // --- the rest of the core's access ---
    ledger.grantReadWriteData(core);
    artifacts.grantReadWrite(core, "runs/*");
    bus.grantPutEventsTo(core);
    // Only factory Lambdas may put events on the bus, whatever IAM grants exist elsewhere in the account.
    // Deny-only: this statement grants nothing to anyone.
    bus.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "OnlyFactoryLambdasPutEvents",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["events:PutEvents"],
        resources: [bus.eventBusArn],
        conditions: { ArnNotEquals: { "aws:PrincipalArn": [coreRole.roleArn] } },
      }),
    );

    // --- the generic Run workflow: start the Runner, check on it until done, collect, hand the Run back to the core,
    //     release on every failure ---
    const runId = sfn.JsonPath.stringAt("$.runId");
    const invoke = (id: string, fn: lambda.IFunction, payload: Record<string, unknown>, timeout: Duration, retryOnServiceExceptions = true) =>
      new tasks.LambdaInvoke(this, id, {
        lambdaFunction: fn,
        payload: sfn.TaskInput.fromObject(payload),
        resultPath: sfn.JsonPath.DISCARD, // nothing a step returns enters execution history
        taskTimeout: sfn.Timeout.duration(timeout),
        retryOnServiceExceptions,
      });

    const runner = runners.runnerFunction;
    const startRunner = invoke("StartRunner", runner, { action: "start", runId }, Duration.minutes(5));
    // The only thing any step returns into the workflow: whether the Run is done, as the factory saw from outside.
    const checkRunner = new tasks.LambdaInvoke(this, "CheckRunner", {
      lambdaFunction: runner,
      payload: sfn.TaskInput.fromObject({ action: "check", runId }),
      resultSelector: { "done.$": "$.Payload.done" },
      resultPath: "$.runner",
      taskTimeout: sfn.Timeout.duration(Duration.minutes(5)),
    });
    const heartbeat = invoke("RunnerHeartbeat", core, { action: "runHeartbeat", runId }, Duration.minutes(2));
    heartbeat.addRetry({ errors: ["States.ALL"], interval: Duration.seconds(5), maxAttempts: 3, backoffRate: 2 });
    const waitForRunner = new sfn.Wait(this, "WaitForRunner", { time: sfn.WaitTime.duration(Duration.seconds(RUN_POLL_SECONDS)) });
    const collectRunner = invoke("CollectRunner", runner, { action: "collect", runId }, Duration.minutes(5));
    // Its retries are all set here, Lambda's service errors among them, so each error name has one retrier.
    const runFinished = invoke("RunFinished", core, { action: "runFinished", runId }, Duration.minutes(10), false);
    // A transient failure, GitHub unreachable or failing on its side, or Lambda's service failing or throttling the
    // invocation, is tried again a few times, briefly, rather than throwing the Run's finished work away (#31,
    // ADR-0014). Repeating runFinished is safe at every step: at worst it posts a second check run, review or comment,
    // or misses a status comment. Logic errors match no retrier, and fail the Run at once.
    runFinished.addRetry({
      errors: [
        TRANSIENT_ERROR,
        "Lambda.ServiceException",
        "Lambda.AWSLambdaException",
        "Lambda.SdkClientException",
        "Lambda.ClientExecutionTimeoutException",
        "Lambda.TooManyRequestsException",
      ],
      interval: Duration.seconds(2),
      backoffRate: 2,
      maxAttempts: 3,
      jitterStrategy: sfn.JitterType.FULL,
    });
    // A write the paced writer deferred, or GitHub refused for a rate limit, is tried again later, not turned into a
    // failed Run (ADR-0011). runFinished is safe to repeat: a deferral comes before any write or Ledger change, and
    // the core heartbeats the Run before throwing, so the sweep leaves it be. About an hour of tries, jittered so
    // Runs deferred together don't come back together; after that the Run fails as any other would.
    runFinished.addRetry({
      errors: [WRITE_DEFERRED_ERROR, RATE_LIMITED_ERROR],
      interval: Duration.seconds(20),
      backoffRate: 1.5,
      maxDelay: Duration.seconds(60),
      maxAttempts: 100,
      jitterStrategy: sfn.JitterType.FULL,
    });
    const releaseFailedRun = invoke("ReleaseFailedRun", core, { action: "runFailed", runId }, Duration.minutes(5));
    releaseFailedRun.addRetry({ errors: ["States.ALL"], interval: Duration.seconds(5), maxAttempts: 3, backoffRate: 2 });
    const failed = new sfn.Fail(this, "RunFailed", { error: "RunFailed", cause: "The Run failed; the core released its Claim and slot." });
    const catchAll = { errors: ["States.ALL"], resultPath: "$.error" };
    for (const step of [startRunner, checkRunner, heartbeat, collectRunner, runFinished]) step.addCatch(releaseFailedRun, catchAll);
    releaseFailedRun.next(failed);

    const workflowLogs = new logs.LogGroup(this, "RunWorkflowLogs", { retention: OPERATIONAL_LOG_RETENTION, removalPolicy: RemovalPolicy.DESTROY });
    const workflow = new sfn.StateMachine(this, "RunWorkflow", {
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(
        startRunner
          .next(checkRunner)
          .next(heartbeat)
          .next(
            new sfn.Choice(this, "RunnerDone")
              .when(sfn.Condition.booleanEquals("$.runner.done", true), collectRunner.next(runFinished).next(new sfn.Succeed(this, "RunDone")))
              .otherwise(waitForRunner.next(checkRunner)),
          ),
      ),
      // Well under the MicroVM's 8-hour cap; a Run that outlives it is reclaimed by the sweep.
      timeout: Duration.seconds(RUN_WORKFLOW_TIMEOUT_SECONDS),
      // Every Run's full execution history; step data stays out (steps carry only the Run's ID anyway).
      logs: { destination: workflowLogs, level: sfn.LogLevel.ALL, includeExecutionData: false },
    });

    // --- operations: alarms from sources outside the Runner, and the Runner's log group (#14) ---
    const operations = new OperationalAlarms(this, "Operations", { workflow, coreLogs });
    // Where the load-test report (scripts/load, #19) finds the core's log entries and the Run workflow's metrics.
    new CfnOutput(this, "CoreLogGroupName", { value: coreLogs.logGroupName });
    new CfnOutput(this, "RunWorkflowArn", { value: workflow.stateMachineArn });
    // The Runner's stdout and stderr go to operations.runnerLogs; its DNS Firewall query logs feed the blocked-egress alarm.
    runners.connectOperations(operations);

    const undeliverable = new sqs.Queue(this, "RunStartedDeadLetters", { enforceSSL: true, encryption: sqs.QueueEncryption.SQS_MANAGED, retentionPeriod: Duration.days(14) });
    new events.Rule(this, "RunStarted", {
      eventBus: bus,
      eventPattern: { source: [EVENT_SOURCE], detailType: [RUN_STARTED] },
      targets: [
        new eventTargets.SfnStateMachine(workflow, {
          input: events.RuleTargetInput.fromObject({ runId: events.EventField.fromPath("$.detail.runId") }),
          deadLetterQueue: undeliverable,
          retryAttempts: 10,
        }),
      ],
    });

    // --- clocks ---
    new scheduler.Schedule(this, "PollSchedule", {
      description: "Poll the Target repos for Triggers.",
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(1)),
      target: new schedulerTargets.LambdaInvoke(core, { input: scheduler.ScheduleTargetInput.fromObject({ action: "poll" }), retryAttempts: 0 }),
    });
    new scheduler.Schedule(this, "SnapshotSchedule", {
      description: "Rebuild Target repos' Runner snapshots that are due (main moved, at most every 30 minutes; at least daily).",
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(10)),
      target: new schedulerTargets.LambdaInvoke(core, { input: scheduler.ScheduleTargetInput.fromObject({ action: "snapshotTick" }), retryAttempts: 0 }),
    });
    new scheduler.Schedule(this, "SweepSchedule", {
      description: "Reclaim the Claims and slots of Runs that stopped heartbeating.",
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(5)),
      target: new schedulerTargets.LambdaInvoke(core, { input: scheduler.ScheduleTargetInput.fromObject({ action: "sweep" }), retryAttempts: 0 }),
    });

  }
}
