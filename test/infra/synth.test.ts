// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { FactoryStack, TARGET_REPOS_MAX_LENGTH } from "../../infra/factory-stack.js";

type Resource = { Type: string; Properties?: Record<string, unknown> };
let template: Template;
let resources: Record<string, Resource>;

const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const json = (v: unknown) => JSON.stringify(v);
/** The logical ID of the IAM role a Lambda function runs as. */
const roleOf = (fnPrefix: string) => {
  const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith(fnPrefix))!;
  return (fn.Properties!.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
};
const statementsFor = (roleId: string) =>
  ofType("AWS::IAM::Policy")
    .filter(([, p]) => json(p.Properties!.Roles).includes(roleId))
    .flatMap(([, p]) => (p.Properties!.PolicyDocument as { Statement: { Action: string | string[]; Effect: string }[] }).Statement);
const actionsFor = (roleId: string) => statementsFor(roleId).flatMap((s) => [s.Action].flat());

let assemblyDir: string;

beforeAll(() => {
  const app = new App();
  template = Template.fromStack(new FactoryStack(app, "SoftwareFactory", { env: { account: "111111111111", region: "us-west-2" } }));
  assemblyDir = app.synth().directory;
  resources = (template.toJSON() as { Resources: Record<string, Resource> }).Resources;
});

describe("CDK app: the factory stack", () => {
  it("stages the Lambda image's Dockerfile into its asset (CDK applies .dockerignore when staging)", () => {
    const assets = readdirSync(assemblyDir).filter((d) => d.startsWith("asset."));
    expect(assets.length).toBeGreaterThan(0);
    expect(assets.some((d) => existsSync(join(assemblyDir, d, "docker", "lambda.Dockerfile")))).toBe(true);
  });

  it("takes the Target repo and the admin role as deploy-time parameters, not hardcoded values", () => {
    const params = (template.toJSON() as { Parameters: Record<string, unknown> }).Parameters;
    expect(Object.keys(params)).toEqual(expect.arrayContaining(["TargetRepo", "AdminRoleArn", "GitHubAppId"]));
  });

  it("takes one Target repo, or several joined by commas, in the same TargetRepo parameter (#40)", () => {
    const params = (template.toJSON() as { Parameters: Record<string, { AllowedPattern: string; MaxLength: number; Default?: unknown }> }).Parameters;
    const param = params.TargetRepo!;
    const allowed = (value: string) => new RegExp(param.AllowedPattern).test(value);
    // The deployed stack's single repo still passes, so a deploy with no new parameters keeps it.
    expect(allowed("rddefauw/cohort-005-project")).toBe(true);
    expect(allowed("factory-org/a,factory-org/b.js,other-org/c_d")).toBe(true);
    for (const bad of ["", "factory-org/a,", ",factory-org/a", "factory-org/a, factory-org/b", "factory-org", "factory-org/a;factory-org/b"]) expect(allowed(bad)).toBe(false);
    expect(param.Default).toBeUndefined();
    expect(param.MaxLength).toBe(TARGET_REPOS_MAX_LENGTH);
    // The core gets the list as is; it splits and checks it itself (parseTargetRepoList).
    const [, core] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("CoreFunction"))!;
    expect((core.Properties!.Environment as { Variables: Record<string, unknown> }).Variables.TARGET_REPOS).toEqual({ Ref: "TargetRepo" });
  });

  it("adds no listener reachable from outside the account", () => {
    const types = Object.values(resources).map((r) => r.Type);
    for (const forbidden of ["AWS::ApiGateway::RestApi", "AWS::ApiGatewayV2::Api", "AWS::Lambda::Url", "AWS::ElasticLoadBalancingV2::LoadBalancer"]) {
      expect(types).not.toContain(forbidden);
    }
    // The only ingress anywhere is from one of the stack's own security groups (the Runner's, to the Bedrock endpoint).
    for (const [, rule] of ofType("AWS::EC2::SecurityGroupIngress")) {
      expect(rule.Properties!.CidrIp).toBeUndefined();
      expect(rule.Properties!.CidrIpv6).toBeUndefined();
      expect(json(rule.Properties!.SourceSecurityGroupId)).toMatch(/Fn::GetAtt/);
    }
    for (const [, p] of ofType("AWS::Lambda::Permission")) expect(json(p.Properties!.Principal)).not.toBe('"*"');
    for (const [, b] of ofType("AWS::S3::Bucket")) {
      expect(b.Properties!.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    }
  });

  it("sends the artifact bucket's server access logs to a private log bucket that expires them (#47)", () => {
    const buckets = ofType("AWS::S3::Bucket");
    const [logsId, logBucket] = buckets.find(([id]) => id.startsWith("RunArtifactsAccessLogs"))!;
    const [artifactsId, artifacts] = buckets.find(([id]) => id.startsWith("RunArtifacts") && id !== logsId)!;
    expect(artifacts.Properties!.LoggingConfiguration).toEqual({ DestinationBucketName: { Ref: logsId }, LogFilePrefix: "run-artifacts/" });
    // The log bucket does not log to itself, keeps S3-managed encryption (log delivery cannot use KMS keys it is not
    // granted) and expires logs on the operational retention.
    expect(logBucket.Properties!.LoggingConfiguration).toBeUndefined();
    expect(json(logBucket.Properties!.BucketEncryption)).toContain("AES256");
    expect(json(logBucket.Properties!.LifecycleConfiguration)).toContain('"ExpirationInDays":30');
    // Log delivery writes through the bucket policy (ACLs are disabled), scoped to this account's artifact bucket.
    const [, policy] = ofType("AWS::S3::BucketPolicy").find(([, p]) => json(p.Properties!.Bucket) === json({ Ref: logsId }))!;
    const delivery = (policy.Properties!.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement.find((s) => json(s.Principal).includes("logging.s3.amazonaws.com"))!;
    expect(delivery).toMatchObject({ Effect: "Allow", Action: "s3:PutObject" });
    expect(json(delivery.Condition)).toContain(artifactsId);
    expect(json(delivery.Condition)).toContain("aws:SourceAccount");
  });

  it("imports the GitHub App key secret and never creates it", () => {
    expect(ofType("AWS::SecretsManager::Secret")).toEqual([]);
  });

  it("lets only the token-minting Lambda's role read the key, backed by a deny-everyone-else resource policy", () => {
    const readers = ofType("AWS::IAM::Policy").filter(([, p]) => json(p.Properties!.PolicyDocument).includes("secretsmanager:GetSecretValue"));
    expect(readers).toHaveLength(1);
    expect(json(readers[0]![1].Properties!.Roles)).toContain(roleOf("CoreFunction"));

    const [[, policy]] = ofType("AWS::SecretsManager::ResourcePolicy") as [[string, Resource]];
    expect(policy.Properties!.BlockPublicPolicy).toBe(true);
    expect(json(policy.Properties!.SecretId)).toContain("secret:software-factory/github-app-private-key");
    const deny = (policy.Properties!.ResourcePolicy as { Statement: Record<string, unknown>[] }).Statement.find((s) => json(s.Action) === '["secretsmanager:GetSecretValue"]')!;
    expect(deny).toMatchObject({ Effect: "Deny", Principal: { AWS: "*" } });
    expect(deny.Condition).toEqual({
      ArnNotEquals: { "aws:PrincipalArn": [{ "Fn::GetAtt": [roleOf("CoreFunction"), "Arn"] }, { Ref: "AdminRoleArn" }] },
    });
  });

  it("gives the runner Lambda no GitHub credential and no factory state: only MicroVMs, its roles to pass, and Run artifacts", () => {
    const actions = actionsFor(roleOf("RunnerRunnerFunction"));
    expect(actions.filter((a) => /^(secretsmanager|dynamodb|events|states|kms|sts):/.test(a))).toEqual([]);
    expect(actions.filter((a) => a.startsWith("iam:"))).toEqual(["iam:PassRole"]);
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("RunnerRunnerFunction"))!;
    expect(Object.keys((fn.Properties!.Environment as { Variables: object }).Variables).filter((k) => /GITHUB|SECRET|LEDGER|BUS/.test(k))).toEqual([]);
  });

  it("gives the core its hourly GitHub write budget, under GitHub's 500 (ADR-0011)", () => {
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("CoreFunction"))!;
    expect((fn.Properties!.Environment as { Variables: Record<string, unknown> }).Variables.GITHUB_HOURLY_WRITE_BUDGET).toBe("450");
  });

  it("gives the core 10 GB of /tmp for its kept seed repos (#42)", () => {
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("CoreFunction"))!;
    expect(fn.Properties!.EphemeralStorage).toEqual({ Size: 10240 });
  });

  it("leaves the concurrency cap to the core's default unless `-c maxConcurrentRuns` sets it (#29)", () => {
    const coreEnv = (t: Template) => {
      const rs = (t.toJSON() as { Resources: Record<string, Resource> }).Resources;
      const [, fn] = Object.entries(rs).find(([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("CoreFunction"))!;
      return (fn.Properties!.Environment as { Variables: Record<string, unknown> }).Variables;
    };
    expect(coreEnv(template)).not.toHaveProperty("MAX_CONCURRENT_RUNS");
    const raised = new App({ context: { maxConcurrentRuns: "20" } });
    expect(coreEnv(Template.fromStack(new FactoryStack(raised, "SoftwareFactory", { env: { account: "111111111111", region: "us-west-2" } })))).toMatchObject({ MAX_CONCURRENT_RUNS: "20" });
    const bad = new App({ context: { maxConcurrentRuns: "0" } });
    expect(() => new FactoryStack(bad, "SoftwareFactory", { env: { account: "111111111111", region: "us-west-2" } })).toThrow(/maxConcurrentRuns/);
  });

  it("no longer deploys the stub Runner", () => {
    expect(ofType("AWS::Lambda::Function").filter(([id]) => id.startsWith("StubRunner"))).toEqual([]);
  });

  it("puts no key material or token in any Lambda's environment", () => {
    for (const [, fn] of ofType("AWS::Lambda::Function")) {
      const vars = json((fn.Properties!.Environment as { Variables?: object } | undefined)?.Variables ?? {});
      expect(vars).not.toMatch(/PRIVATE KEY|ghs_|TOKEN/i);
    }
  });

  it("lets only factory Lambdas put events on the bus", () => {
    const putters = ofType("AWS::IAM::Policy").filter(([, p]) => json(p.Properties!.PolicyDocument).includes("events:PutEvents"));
    expect(putters.map(([, p]) => json(p.Properties!.Roles))).toEqual([expect.stringContaining(roleOf("CoreFunction"))]);
    const [[, busPolicy]] = ofType("AWS::Events::EventBusPolicy") as [[string, Resource]];
    const statement = busPolicy.Properties!.Statement as Record<string, unknown>;
    expect(statement).toMatchObject({ Effect: "Deny", Principal: { AWS: "*" }, Action: "events:PutEvents" });
    expect(json(statement.Condition)).toContain(roleOf("CoreFunction"));
  });

  describe("the Run workflow", () => {
    type State = {
      Type: string;
      Next?: string;
      End?: boolean;
      ResultPath?: unknown;
      ResultSelector?: Record<string, unknown>;
      Seconds?: number;
      Default?: string;
      Choices?: { Variable: string; BooleanEquals: boolean; Next: string }[];
      Catch?: { ErrorEquals: string[]; Next: string }[];
      Retry?: { ErrorEquals: string[]; IntervalSeconds?: number; BackoffRate?: number; MaxAttempts?: number; MaxDelaySeconds?: number; JitterStrategy?: string }[];
      Parameters?: { Payload?: Record<string, unknown> };
    };
    let states: Record<string, State>;
    let timeoutSeconds: number;

    beforeAll(() => {
      const [[, sm]] = ofType("AWS::StepFunctions::StateMachine") as [[string, Resource]];
      expect(sm.Properties!.StateMachineType).toBe("STANDARD");
      // The definition is a Fn::Join of strings and tokens; tokens become placeholders so it parses.
      const parts = (sm.Properties!.DefinitionString as { "Fn::Join": [string, unknown[]] })["Fn::Join"][1];
      const definition = parts.map((p) => (typeof p === "string" ? p : "TOKEN")).join("");
      const parsed = JSON.parse(definition) as { States: typeof states; TimeoutSeconds: number };
      states = parsed.States;
      timeoutSeconds = parsed.TimeoutSeconds;
    });

    it("starts the Runner, checks on it from outside until it is done, collects, then hands the Run back to the core", () => {
      expect(states.StartRunner).toMatchObject({ Type: "Task", Next: "CheckRunner" });
      expect(states.StartRunner!.Parameters!.Payload).toEqual({ action: "start", "runId.$": "$.runId" });
      expect(states.CheckRunner).toMatchObject({ Type: "Task", Next: "RunnerHeartbeat" });
      expect(states.RunnerHeartbeat!.Parameters!.Payload).toEqual({ action: "runHeartbeat", "runId.$": "$.runId" });
      expect(states.RunnerDone).toMatchObject({ Type: "Choice", Choices: [{ Variable: "$.runner.done", BooleanEquals: true, Next: "CollectRunner" }], Default: "WaitForRunner" });
      expect(states.WaitForRunner).toMatchObject({ Type: "Wait", Seconds: 30, Next: "CheckRunner" });
      expect(states.CollectRunner).toMatchObject({ Type: "Task", Next: "RunFinished" });
      expect(states.RunFinished!.Parameters!.Payload).toEqual({ action: "runFinished", "runId.$": "$.runId" });
    });

    it("observes Runs from outside: no step waits for a task token, so nothing in a Runner can conclude a Run", () => {
      const definition = JSON.stringify(states);
      expect(definition).not.toContain("waitForTaskToken");
      expect(definition).not.toContain("Task.Token");
    });

    it("times out well under the MicroVM's 8-hour cap", () => {
      expect(timeoutSeconds).toBeGreaterThan(0);
      expect(timeoutSeconds).toBeLessThanOrEqual(4 * 3600);
    });

    it("releases the Claim on every failure path, through the core", () => {
      for (const [name, state] of Object.entries(states)) {
        if (state.Type !== "Task" || name === "ReleaseFailedRun") continue;
        expect(state.Catch).toEqual([expect.objectContaining({ ErrorEquals: ["States.ALL"], Next: "ReleaseFailedRun" })]);
      }
      expect(states.ReleaseFailedRun!.Parameters!.Payload).toEqual({ action: "runFailed", "runId.$": "$.runId" });
      expect(states.ReleaseFailedRun!.Next).toBe("RunFailed");
    });

    it("retries runFinished, jittered, for about an hour when a GitHub write was deferred or rate-limited, before it fails the Run (ADR-0011)", () => {
      const retry = states.RunFinished!.Retry!;
      const ours = retry.find((r) => r.ErrorEquals.includes("GitHubWriteDeferred"))!;
      expect(ours).toMatchObject({ ErrorEquals: ["GitHubWriteDeferred", "GitHubRateLimitedError"], IntervalSeconds: 20, BackoffRate: 1.5, MaxDelaySeconds: 60, JitterStrategy: "FULL" });
      // Mean jittered delay is half of up to 60 s, so 100 tries is about an hour.
      expect(ours.MaxAttempts! * 30).toBeGreaterThanOrEqual(45 * 60);
      // Retries come before the catch that releases the Run as failed.
      expect(states.RunFinished!.Catch).toEqual([expect.objectContaining({ ErrorEquals: ["States.ALL"], Next: "ReleaseFailedRun" })]);
    });

    it("retries runFinished a few times, briefly and jittered, on transient GitHub and Lambda errors, before it fails the Run (#31)", () => {
      const retry = states.RunFinished!.Retry!;
      const transient = retry.find((r) => r.ErrorEquals.includes("GitHubTransientError"))!;
      expect(transient).toMatchObject({ IntervalSeconds: 2, BackoffRate: 2, MaxAttempts: 3, JitterStrategy: "FULL" });
      expect([...transient.ErrorEquals].sort()).toEqual(
        [
          "GitHubTransientError",
          "Lambda.AWSLambdaException",
          "Lambda.ClientExecutionTimeoutException",
          "Lambda.SdkClientException",
          "Lambda.ServiceException",
          "Lambda.TooManyRequestsException",
        ].sort(),
      );
      // Logic errors are never retried: no retrier matches everything, and each error name has exactly one retrier.
      const names = retry.flatMap((r) => r.ErrorEquals);
      expect(names).not.toContain("States.ALL");
      expect(new Set(names).size).toBe(names.length);
      expect(retry).toHaveLength(2);
    });

    it("is generic: it carries only the Run's ID and whether the Runner is done, and discards everything else steps return", () => {
      for (const [name, state] of Object.entries(states).filter(([, s]) => s.Type === "Task")) {
        if (name === "CheckRunner") {
          expect(state.ResultSelector).toEqual({ "done.$": "$.Payload.done" });
          expect(state.ResultPath).toBe("$.runner");
        } else expect(state.ResultPath).toBeNull();
        expect(Object.keys(state.Parameters!.Payload!).filter((k) => k !== "action")).toEqual(["runId.$"]);
      }
      expect(Object.values(states).map((s) => s.Type).sort()).toEqual(["Choice", "Fail", "Succeed", "Task", "Task", "Task", "Task", "Task", "Task", "Wait"]);
    });
  });

  describe("operations (#14)", () => {
    const logGroupOf = (fnPrefix: string) => {
      const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith(fnPrefix))!;
      return ((fn.Properties!.LoggingConfig as { LogGroup: { Ref: string } }).LogGroup).Ref;
    };

    it("keeps every log group, the Lambdas', the Run workflow's and the Runner's, for 30 days", () => {
      const groups = ofType("AWS::Logs::LogGroup");
      expect(groups.map(([id]) => id)).toEqual(expect.arrayContaining([logGroupOf("CoreFunction"), logGroupOf("RunnerRunnerFunction"), expect.stringMatching(/^RunWorkflowLogs/), expect.stringMatching(/^OperationsRunnerLogs/)]));
      for (const [, g] of groups) expect(g.Properties!.RetentionInDays).toBe(30);
    });

    it("logs the core as JSON, so its recorded Run outcomes can be counted", () => {
      const [, core] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("CoreFunction"))!;
      expect(core.Properties!.LoggingConfig).toMatchObject({ LogFormat: "JSON" });
      const [[, filter]] = ofType("AWS::Logs::MetricFilter").filter(([, f]) => json(f.Properties).includes("RunOutcomes")) as [[string, Resource]];
      expect(filter.Properties!.LogGroupName).toEqual({ Ref: logGroupOf("CoreFunction") });
    });

    it("sends the Run workflow's full execution history to CloudWatch Logs, without step data", () => {
      const [[, sm]] = ofType("AWS::StepFunctions::StateMachine") as [[string, Resource]];
      expect(sm.Properties!.LoggingConfiguration).toMatchObject({ Level: "ALL", IncludeExecutionData: false });
    });

    it("alarms on failed and stuck Runs to the factory's alarm topic, with an optional email subscription", () => {
      const names = ofType("AWS::CloudWatch::Alarm").map(([id]) => id);
      expect(names).toEqual(expect.arrayContaining([expect.stringMatching(/FailedRunAlarm/), expect.stringMatching(/StuckRunAlarm/)]));
      expect(ofType("AWS::SNS::Topic")).toHaveLength(1);
      expect(Object.keys((template.toJSON() as { Parameters: object }).Parameters)).toContain("AlarmEmail");
    });

    it("lets no Runner role put metrics, write the core's logs or publish alarms: its logs go only to the Runner log group", () => {
      const runnerRoles = ofType("AWS::IAM::Role").filter(([id]) => /^Runner(Explore|Implement|Review|Rework|Verify)ExecutionRole/.test(id));
      expect(runnerRoles).toHaveLength(5);
      const [runnerLogs] = ofType("AWS::Logs::LogGroup").find(([id]) => id.startsWith("OperationsRunnerLogs"))!;
      for (const [id] of runnerRoles) {
        expect(actionsFor(id).filter((a) => /^(cloudwatch|sns):/.test(a))).toEqual([]);
        const logStatements = statementsFor(id).filter((st) => [st.Action].flat().some((a) => a.startsWith("logs:")));
        expect(logStatements.length).toBeGreaterThan(0);
        for (const st of logStatements) expect([(st as { Resource?: unknown }).Resource].flat().every((r) => json(r).includes(runnerLogs))).toBe(true);
      }
    });
  });

  it("polls, sweeps and ticks the snapshot builder on EventBridge Scheduler", () => {
    const inputs = ofType("AWS::Scheduler::Schedule").map(([, s]) => JSON.parse((s.Properties!.Target as { Input: string }).Input) as { action: string });
    expect(inputs.map((i) => i.action).sort()).toEqual(["poll", "snapshotTick", "sweep"]);
  });

  it("ticks the snapshot builder more often than its 30-minute debounce, so a moved main is picked up promptly", () => {
    const [, tick] = ofType("AWS::Scheduler::Schedule").find(([, s]) => json(s.Properties!.Target).includes("snapshotTick"))!;
    expect(tick.Properties!.ScheduleExpression).toBe("rate(10 minutes)");
  });

  it("starts one workflow execution per Run started on the bus", () => {
    template.hasResourceProperties("AWS::Events::Rule", { EventPattern: { source: ["software-factory"], "detail-type": ["Run started"] } });
  });
});
