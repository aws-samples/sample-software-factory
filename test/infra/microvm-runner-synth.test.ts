// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Lambda MicroVM Runner's IAM, egress and network properties (#12, and the #3 security review), from the
// synthesized factory stack.
import { App, Stack } from "aws-cdk-lib";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { FactoryStack } from "../../infra/factory-stack.js";
import { MicrovmRunnerInfra, RUNNER_ALLOWED_DOMAINS } from "../../infra/microvm-runner.js";
import { defineTargetRepos } from "../../src/core/target-repos.js";

type Statement = { Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, unknown>; Sid?: string };
type Resource = { Type: string; Properties?: Record<string, any> };
let template: Template;
let resources: Record<string, Resource>;

const json = (v: unknown) => JSON.stringify(v);
const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const role = (prefix: string) => ofType("AWS::IAM::Role").find(([id]) => id.startsWith(prefix))!;
const fnRole = (prefix: string) => (ofType("AWS::Lambda::Function").find(([id]) => id.startsWith(prefix))![1].Properties!.Role as { "Fn::GetAtt": [string] })["Fn::GetAtt"][0];
const statementsFor = (roleId: string): Statement[] => [
  ...ofType("AWS::IAM::Policy")
    .filter(([, p]) => json(p.Properties!.Roles).includes(`"${roleId}"`))
    .flatMap(([, p]) => p.Properties!.PolicyDocument.Statement as Statement[]),
  ...((resources[roleId]!.Properties!.Policies ?? []) as { PolicyDocument: { Statement: Statement[] } }[]).flatMap((p) => p.PolicyDocument.Statement),
];
const actionsOf = (statements: Statement[]) => statements.flatMap((s) => [s.Action].flat());
const TASKS = ["Explore", "Implement", "Review", "Rework", "Verify"];
const runnerSubnets = () => ofType("AWS::EC2::Subnet").filter(([id]) => id.startsWith("RunnerEgressVpcrunnerSubnet")).map(([id]) => id);
const runnerSecurityGroup = (): string => {
  const [[, connector]] = ofType("AWS::Lambda::NetworkConnector") as [[string, Resource]];
  return connector.Properties!.Configuration.VpcEgressConfiguration.SecurityGroupIds[0]["Fn::GetAtt"][0];
};

/** A role's Bedrock statements: invoke only, and only on `own` profiles or on models through them. */
function expectOnlyOwnProfiles(statements: Statement[], own: string[], all: string[]) {
  const bedrock = statements.filter((s) => actionsOf([s]).some((a) => a.startsWith("bedrock:")));
  expect(bedrock.length).toBeGreaterThan(0);
  expect(actionsOf(bedrock).every((a) => a === "bedrock:InvokeModel" || a === "bedrock:InvokeModelWithResponseStream")).toBe(true);
  const arns = own.map((id) => ({ "Fn::GetAtt": [id, "InferenceProfileArn"] }));
  for (const s of bedrock) {
    const through = (s.Condition as { StringEquals?: Record<string, unknown> } | undefined)?.StringEquals?.["bedrock:InferenceProfileArn"];
    const scoped = json([s.Resource].flat()) === json(arns) || (through !== undefined && json([through].flat()) === json(arns));
    expect(scoped, json(s)).toBe(true);
  }
  for (const other of all.filter((p) => !own.includes(p))) expect(json(bedrock)).not.toContain(`"${other}"`);
}

beforeAll(() => {
  template = Template.fromStack(new FactoryStack(new App(), "SoftwareFactory", { env: { account: "111111111111", region: "us-west-2" } }));
  resources = (template.toJSON() as { Resources: Record<string, Resource> }).Resources;
});

describe("Runner execution roles", () => {
  it("are one per Task, each under the Runner permissions boundary", () => {
    const [boundaryId] = ofType("AWS::IAM::ManagedPolicy").find(([id]) => id.startsWith("RunnerRunnerBoundary"))!;
    for (const task of TASKS) {
      const [, r] = role(`Runner${task}ExecutionRole`);
      expect(r.Properties!.PermissionsBoundary).toEqual({ Ref: boundaryId });
      expect(json(r.Properties!.AssumeRolePolicyDocument)).toContain("lambda.amazonaws.com");
    }
  });

  it("sit under a boundary that denies IAM, STS, Secrets Manager, DynamoDB, EventBridge and Step Functions (and S3 and Lambda)", () => {
    const [, boundary] = ofType("AWS::IAM::ManagedPolicy").find(([id]) => id.startsWith("RunnerRunnerBoundary"))!;
    const statements = boundary.Properties!.PolicyDocument.Statement as Statement[];
    const denied = statements.filter((s) => s.Effect === "Deny").flatMap((s) => [s.Action].flat());
    expect(denied).toEqual(expect.arrayContaining(["iam:*", "sts:*", "secretsmanager:*", "dynamodb:*", "events:*", "states:*", "s3:*", "lambda:*"]));
    const allowed = statements.filter((s) => s.Effect === "Allow").flatMap((s) => [s.Action].flat());
    expect(allowed.every((a) => a.startsWith("bedrock:InvokeModel") || a.startsWith("logs:"))).toBe(true);
  });

  it("give Verify no Bedrock access at all: runtime logs only", () => {
    const [verifyId] = role("RunnerVerifyExecutionRole");
    expect(actionsOf(statementsFor(verifyId)).sort()).toEqual(["logs:CreateLogStream", "logs:PutLogEvents"]);
  });

  it("let each agent Task invoke only its own application inference profiles, one per model it may run on", () => {
    const profiles = Object.fromEntries(ofType("AWS::Bedrock::ApplicationInferenceProfile").map(([id, p]) => [p.Properties!.InferenceProfileName as string, id]));
    // The registry overrides no model, so each Task has one profile, for its default model.
    expect(Object.keys(profiles).sort()).toEqual(["software-factory-explore", "software-factory-implement", "software-factory-review", "software-factory-rework"]);
    for (const task of ["Explore", "Implement", "Review", "Rework"]) {
      const [roleId] = role(`Runner${task}ExecutionRole`);
      const own = profiles[`software-factory-${task.toLowerCase()}`]!;
      expectOnlyOwnProfiles(statementsFor(roleId), [own], Object.values(profiles));
    }
  });

  it("give every Task's profiles the model the registry gives that Task: Opus for implement and rework, Sonnet for explore and review", () => {
    const source = (name: string) => json(ofType("AWS::Bedrock::ApplicationInferenceProfile").find(([, p]) => p.Properties!.InferenceProfileName === name)![1].Properties!.ModelSource);
    for (const task of ["implement", "rework"]) expect(source(`software-factory-${task}`)).toContain("OpusInferenceProfileSource");
    for (const task of ["explore", "review"]) expect(source(`software-factory-${task}`)).toContain("SonnetInferenceProfileSource");
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("RunnerRunnerFunction"))!;
    const models = json(fn.Properties!.Environment.Variables.MODEL_ARNS);
    expect(models).toMatch(/\\"review\\":\{\\"claude-sonnet-5-5\\":/);
    expect(models).toMatch(/\\"implement\\":\{\\"claude-opus-5-5\\":/);
  });

  it("add a profile for a Task only when a registered repo runs it on another model, and only that Task's role may invoke it", () => {
    const stack = new Stack(new App(), "Profiles", { env: { account: "111111111111", region: "us-west-2" } });
    const infra = new MicrovmRunnerInfra(stack, "Runner", {
      artifacts: Bucket.fromBucketName(stack, "Artifacts", "amzn-s3-demo-factory-artifacts"),
      code: lambda.DockerImageCode.fromEcr(ecr.Repository.fromRepositoryName(stack, "Repo", "factory")),
      coreRole: new iam.Role(stack, "Core", { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") }),
      targets: defineTargetRepos([{ repo: "factory-org/hard", autonomous: false, models: { review: "claude-opus-5-5" } }]),
    });
    expect(infra.inferenceProfiles.map((p) => `${p.task}:${p.model}`)).toEqual(["explore:claude-sonnet-5-5", "implement:claude-opus-5-5", "review:claude-sonnet-5-5", "review:claude-opus-5-5", "rework:claude-opus-5-5"]);
    const t = Template.fromStack(stack).toJSON() as { Resources: Record<string, Resource> };
    resources = t.Resources;
    try {
      const all = Object.fromEntries(ofType("AWS::Bedrock::ApplicationInferenceProfile").map(([id, p]) => [p.Properties!.InferenceProfileName as string, id]));
      expect(json(resources[all["software-factory-review-claude-opus-5-5"]!]!.Properties!.ModelSource)).toContain("OpusInferenceProfileSource");
      expectOnlyOwnProfiles(statementsFor(role("RunnerReviewExecutionRole")[0]), [all["software-factory-review"]!, all["software-factory-review-claude-opus-5-5"]!], Object.values(all));
      expectOnlyOwnProfiles(statementsFor(role("RunnerExploreExecutionRole")[0]), [all["software-factory-explore"]!], Object.values(all));
    } finally {
      resources = (template.toJSON() as { Resources: Record<string, Resource> }).Resources;
    }
  });

  it("have no S3, Secrets Manager, DynamoDB, EventBridge, Step Functions, IAM, STS or Lambda permissions: bundles leave through presigned URLs", () => {
    for (const task of TASKS) {
      const actions = actionsOf(statementsFor(role(`Runner${task}ExecutionRole`)[0]));
      expect(actions.filter((a) => !/^(bedrock|logs):/.test(a))).toEqual([]);
    }
  });
});

describe("Run outcomes", () => {
  it("can't be reported from inside a Runner: nothing in the stack may send Step Functions task results", () => {
    for (const [, p] of [...ofType("AWS::IAM::Policy"), ...ofType("AWS::IAM::ManagedPolicy")]) {
      const allows = (p.Properties!.PolicyDocument.Statement as Statement[]).filter((s) => s.Effect === "Allow");
      expect(actionsOf(allows).filter((a) => /^states:(SendTask|\*)/.test(a) || a === "*")).toEqual([]);
    }
  });

  it("lets the runner Lambda pass only the Runner's execution roles, to Lambda only", () => {
    const pass = statementsFor(fnRole("RunnerRunnerFunction")).filter((s) => actionsOf([s]).includes("iam:PassRole"));
    expect(pass).toHaveLength(1);
    const passed = json(pass[0]!.Resource);
    for (const task of TASKS) expect(passed).toContain(role(`Runner${task}ExecutionRole`)[0]);
    expect((pass[0]!.Resource as unknown[]).length).toBe(TASKS.length);
    expect(pass[0]!.Condition).toEqual({ StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" } });
  });

  it("runs agent Tasks with Claude Code, now that agent egress goes through Network Firewall (#13)", () => {
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("RunnerRunnerFunction"))!;
    expect(fn.Properties!.Environment.Variables.AGENT_MODE).toBe("claude-code");
    expect(ofType("AWS::NetworkFirewall::Firewall").length).toBeGreaterThan(0);
  });
});

describe("Runner egress", () => {
  it("goes through a VPC Network Connector for MicroVMs, in the Runner's private subnets, with no Elastic IPs (ADR-0005)", () => {
    const [[, connector]] = ofType("AWS::Lambda::NetworkConnector") as [[string, Resource]];
    const config = connector.Properties!.Configuration.VpcEgressConfiguration;
    expect(config.AssociatedComputeResourceTypes).toEqual(["MicroVm"]);
    expect(config.ElasticIpConfiguration).toBeUndefined();
    expect(config.SubnetIds.map((s: { Ref: string }) => s.Ref).sort()).toEqual(runnerSubnets().sort());
    for (const id of runnerSubnets()) expect(resources[id]!.Properties!.MapPublicIpOnLaunch).toBe(false);
    template.resourceCountIs("AWS::EC2::NatGateway", 1);
  });

  it("allows HTTPS out and DNS only to the VPC resolver, and nothing in", () => {
    const [[, connector]] = ofType("AWS::Lambda::NetworkConnector") as [[string, Resource]];
    const sgId = connector.Properties!.Configuration.VpcEgressConfiguration.SecurityGroupIds[0]["Fn::GetAtt"][0];
    const sg = resources[sgId]!;
    expect(sg.Properties!.SecurityGroupIngress).toBeUndefined();
    const egress = sg.Properties!.SecurityGroupEgress as { CidrIp: unknown; FromPort: number; ToPort: number; IpProtocol: string }[];
    expect(egress.filter((r) => r.CidrIp === "0.0.0.0/0")).toEqual([expect.objectContaining({ IpProtocol: "tcp", FromPort: 443, ToPort: 443 })]);
    expect(egress.filter((r) => r.FromPort === 53).every((r) => r.CidrIp !== "0.0.0.0/0")).toBe(true);
  });

  it("blocks every domain not on the allow-list (npm, Bedrock, the factory's own bucket), and GitHub isn't on it", () => {
    const lists = ofType("AWS::Route53Resolver::FirewallDomainList");
    const [, allowList] = lists.find(([id]) => id.includes("AllowedDomains"))!;
    const domains = allowList.Properties!.Domains as unknown[];
    expect(domains.slice(0, RUNNER_ALLOWED_DOMAINS.length)).toEqual(RUNNER_ALLOWED_DOMAINS);
    expect(json(domains[RUNNER_ALLOWED_DOMAINS.length])).toMatch(/RunArtifacts.*\.s3\.us-west-2\.amazonaws\.com/);
    expect(domains).toHaveLength(RUNNER_ALLOWED_DOMAINS.length + 1);
    expect(json(domains)).not.toMatch(/github|\*/);

    template.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroup", {
      FirewallRules: [
        // Allowed names keep their CNAME chain: the bucket's name answers with a CNAME to s3-r-w.<region>.amazonaws.com,
        // which the catch-all BLOCK rule would otherwise NXDOMAIN (seen in us-west-2, 2026-12-03).
        { Priority: 100, Action: "ALLOW", FirewallDomainRedirectionAction: "TRUST_REDIRECTION_DOMAIN", FirewallDomainListId: { "Fn::GetAtt": [lists.find(([id]) => id.includes("AllowedDomains"))![0], "Id"] } },
        { Priority: 200, Action: "BLOCK", BlockResponse: "NXDOMAIN", FirewallDomainListId: { "Fn::GetAtt": [lists.find(([id]) => id.includes("AllDomains"))![0], "Id"] } },
      ],
    });
    const [[, association]] = ofType("AWS::Route53Resolver::FirewallRuleGroupAssociation") as [[string, Resource]];
    const [vpcId] = ofType("AWS::EC2::VPC").find(([id]) => id.startsWith("RunnerEgressVpc"))!;
    expect(association.Properties!.VpcId).toEqual({ Ref: vpcId });
    expect(lists.find(([id]) => id.includes("AllDomains"))![1].Properties!.Domains).toEqual(["*"]);
  });

  it("reaches S3 through a gateway endpoint that admits only Run artifacts", () => {
    const [[, endpoint]] = ofType("AWS::EC2::VPCEndpoint") as [[string, Resource]];
    const statements = endpoint.Properties!.PolicyDocument.Statement as Statement[];
    expect(statements).toHaveLength(1);
    expect([statements[0]!.Action].flat().sort()).toEqual(["s3:GetObject", "s3:PutObject"]);
    expect(json(statements[0]!.Resource)).toMatch(/RunArtifacts.*\/runs\/\*/);
  });

  it("logs DNS queries from the egress VPC", () => {
    template.resourceCountIs("AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation", 1);
  });
});

describe("Nothing inside the MicroVM is reachable from the VPC", () => {
  it("has no ingress rule into the Runner, and no load balancer; the only ingress is the Runner's own HTTPS to the Bedrock endpoint", () => {
    const types = Object.values(resources).map((r) => r.Type);
    for (const forbidden of ["AWS::ElasticLoadBalancingV2::LoadBalancer", "AWS::ElasticLoadBalancing::LoadBalancer"]) expect(types).not.toContain(forbidden);
    const runnerSg = runnerSecurityGroup();
    expect(resources[runnerSg]!.Properties!.SecurityGroupIngress).toBeUndefined();
    for (const [, sg] of ofType("AWS::EC2::SecurityGroup")) expect(sg.Properties!.SecurityGroupIngress).toBeUndefined();
    const ingress = ofType("AWS::EC2::SecurityGroupIngress");
    expect(ingress).toHaveLength(1);
    expect(ingress[0]![1].Properties).toMatchObject({ IpProtocol: "tcp", FromPort: 443, ToPort: 443, SourceSecurityGroupId: { "Fn::GetAtt": [runnerSg, "GroupId"] } });
    expect(json(ingress[0]![1].Properties!.GroupId)).toContain("BedrockEndpointSg");
    expect(ingress.map(([, r]) => r.Properties!.GroupId)).not.toContainEqual({ "Fn::GetAtt": [runnerSg, "GroupId"] });
  });

  it("is reached only through Lambda's managed HTTP ingress, whose JWE tokens only the runner Lambda may mint", () => {
    const minters = ofType("AWS::IAM::Policy").filter(([, p]) => json(p.Properties!.PolicyDocument).includes("lambda:CreateMicrovmAuthToken"));
    expect(minters.map(([, p]) => json(p.Properties!.Roles))).toEqual([expect.stringContaining(fnRole("RunnerRunnerFunction"))]);
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("RunnerRunnerFunction"))!;
    expect(json(fn.Properties!.Environment.Variables.INGRESS_CONNECTOR_ARN)).toContain("aws-network-connector:HTTP_INGRESS");
  });
});

describe("Driving and ending Runs", () => {
  // Lambda authorizes per-MicroVM calls against the image the MicroVM started from (seen in us-west-2, 2026-12-03).
  const grants = (fn: string, action: string) => json(statementsFor(fnRole(fn)).filter((s) => [s.Action].flat().includes(action)).map((s) => s.Resource));

  it("lets the runner Lambda check, authorize and end MicroVMs started from Runner images, and no others", () => {
    for (const action of ["lambda:GetMicrovm", "lambda:CreateMicrovmAuthToken", "lambda:TerminateMicrovm"]) {
      const resources = grants("RunnerRunnerFunction", action);
      expect(resources, action).toContain(":microvm-image:sf-runner-*");
      expect(resources, action).toContain(":microvm:*");
      expect(resources, action).not.toContain('"*"');
    }
  });

  it("lets the core Lambda terminate MicroVMs started from Runner images", () => {
    const resources = grants("CoreFunction", "lambda:TerminateMicrovm");
    expect(resources).toContain(":microvm-image:sf-runner-*");
    expect(resources).not.toContain('"*"');
  });
});

describe("Snapshot builds", () => {
  it("are started only by the core Lambda, passing only the build role, which reads only snapshot code artifacts", () => {
    const builders = ofType("AWS::IAM::Policy").filter(([, p]) => json(p.Properties!.PolicyDocument).includes("lambda:CreateMicrovmImage"));
    expect(builders.map(([, p]) => json(p.Properties!.Roles))).toEqual([expect.stringContaining(fnRole("CoreFunction"))]);
    const [buildId] = role("RunnerSnapshotBuildRole");
    const statements = statementsFor(buildId);
    expect(actionsOf(statements).filter((a) => a.startsWith("s3:")).every((a) => /^s3:(Get|List)/.test(a))).toBe(true);
    expect(json(statements.filter((s) => actionsOf([s]).some((a) => a.startsWith("s3:"))).map((s) => s.Resource))).toContain("/snapshots/*");
    expect(actionsOf(statements).filter((a) => !/^(s3|logs):/.test(a))).toEqual([]);
  });

  it("let the core Lambda create images, which Lambda authorizes against resource * (seen in us-west-2, 2026-12-03)", () => {
    const [, policy] = ofType("AWS::IAM::Policy").find(([, p]) => json(p.Properties!.PolicyDocument).includes("lambda:CreateMicrovmImage"))!;
    const create = (policy.Properties!.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[]).filter((s) => [s.Action].flat().includes("lambda:CreateMicrovmImage"));
    expect(create.map((s) => [[s.Action].flat(), s.Resource])).toEqual([[["lambda:CreateMicrovmImage"], "*"]]);
  });

  it("let the core Lambda pass only Lambda's default egress connector, which image builds use", () => {
    const [, policy] = ofType("AWS::IAM::Policy").find(([, p]) => json(p.Properties!.PolicyDocument).includes("lambda:CreateMicrovmImage"))!;
    const pass = (policy.Properties!.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[]).filter((s) => [s.Action].flat().includes("lambda:PassNetworkConnector"));
    expect(pass).toHaveLength(1);
    expect(json(pass[0]!.Resource)).toContain(":lambda:us-west-2:aws:network-connector:aws-network-connector:INTERNET_EGRESS");
    expect(json(pass[0]!.Resource)).not.toContain("HTTP_INGRESS");
  });
});

describe("Runner logs and egress alarms (#14's hooks)", () => {
  const runnerLogsId = () => ofType("AWS::Logs::LogGroup").find(([id]) => id.startsWith("OperationsRunnerLogs"))![0];
  const runnerLogsArn = () => ({ "Fn::GetAtt": [runnerLogsId(), "Arn"] });
  const logsStatements = (roleId: string) => statementsFor(roleId).filter((s) => actionsOf([s]).some((a) => a.startsWith("logs:")));

  it("let every MicroVM execution role, Verify's included, write logs only to the Runner log group, and never put metrics or publish", () => {
    for (const task of TASKS) {
      const [roleId] = role(`Runner${task}ExecutionRole`);
      const statements = logsStatements(roleId);
      expect(statements.length).toBeGreaterThan(0);
      for (const s of statements) {
        expect(actionsOf([s]).sort()).toEqual(["logs:CreateLogStream", "logs:PutLogEvents"]);
        expect([s.Resource].flat().every((r) => json(r).includes(runnerLogsId()))).toBe(true);
      }
      expect(actionsOf(statementsFor(roleId)).filter((a) => /^(cloudwatch|sns):/.test(a))).toEqual([]);
    }
  });

  it("send the MicroVMs' own logs and the factory's copy of each job's output to the Runner log group", () => {
    const [, fn] = ofType("AWS::Lambda::Function").find(([id]) => id.startsWith("RunnerRunnerFunction"))!;
    expect(fn.Properties!.Environment.Variables.RUNTIME_LOG_GROUP).toEqual({ Ref: runnerLogsId() });
    expect(fn.Properties!.Environment.Variables.RUNNER_LOG_GROUP).toEqual({ Ref: runnerLogsId() });
    const statements = logsStatements(fnRole("RunnerRunnerFunction"));
    expect(actionsOf(statements).sort()).toEqual(["logs:CreateLogStream", "logs:PutLogEvents"]);
    expect(json(statements.map((s) => s.Resource))).toContain(json(runnerLogsArn()));
    expect(ofType("AWS::Logs::LogGroup").filter(([id]) => id.startsWith("RunnerRuntimeLogs"))).toEqual([]);
  });

  it("never alarm on the Runner log group", () => {
    const filters = ofType("AWS::Logs::MetricFilter").filter(([, f]) => json(f.Properties!.LogGroupName).includes(runnerLogsId()));
    expect(filters).toEqual([]);
  });

  it("log the egress VPC's DNS queries for 30 days, and alarm on every query DNS Firewall blocks", () => {
    const [queryLogsId, queryLogs] = ofType("AWS::Logs::LogGroup").find(([id]) => id.startsWith("RunnerResolverQueryLogs"))!;
    expect(queryLogs.Properties!.RetentionInDays).toBe(30);
    const [[configId, config]] = ofType("AWS::Route53Resolver::ResolverQueryLoggingConfig") as [[string, Resource]];
    expect(json(config.Properties!.DestinationArn)).toContain(queryLogsId);
    const [[, association]] = ofType("AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation") as [[string, Resource]];
    const [vpcId] = ofType("AWS::EC2::VPC").find(([id]) => id.startsWith("RunnerEgressVpc"))!;
    expect(association.Properties).toEqual({ ResolverQueryLogConfigId: { "Fn::GetAtt": [configId, "Id"] }, ResourceId: { Ref: vpcId } });

    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => json(f.Properties).includes("BlockedEgressQueries"))!;
    expect(filter.Properties!.LogGroupName).toEqual({ Ref: queryLogsId });
    const alarms = ofType("AWS::CloudWatch::Alarm").filter(([id]) => id.includes("BlockedEgressAlarm"));
    expect(alarms).toHaveLength(1);
    expect(json(alarms[0]![1].Properties!.AlarmActions)).toContain("OperationsAlarmTopic");
  });
});
