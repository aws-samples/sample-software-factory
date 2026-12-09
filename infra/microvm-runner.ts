// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Lambda MicroVM Runner's AWS side (#12, ADR-0005): the egress VPC and Network Connector with a DNS Firewall
// allow-list, the per-Task execution roles under one permissions boundary, the snapshot build role, the runner Lambda
// the Run workflow drives, and what the core Lambda needs to build snapshots and terminate Runs.
//
// What the review on #3 asks of it, and where:
// - Runner egress only through the Network Connector, in private subnets behind a NAT gateway (ADR-0005, condition 1),
//   with DNS only to the VPC resolver and a DNS Firewall allow-list: the npm registry, Bedrock, and the factory's own
//   artifact bucket. No GitHub. Since #13 (ADR-0006), internet traffic also goes through Network Firewall, which
//   passes only the npm registry and blocks direct-IP connections, and Bedrock is reached on an interface endpoint.
// - Nothing reaches the MicroVM from the VPC: the connector's security group has no ingress rules, and the only way
//   in is Lambda's managed HTTP ingress behind JWE tokens, which only the runner Lambda can mint.
// - Execution roles are assumed to be agent-readable: one per Task, Bedrock only on the Task's own inference profile
//   (none for Verify), runtime logs, and nothing else, under a boundary denying IAM, STS, Secrets Manager, DynamoDB,
//   EventBridge, Step Functions, Lambda and S3. No S3 write: bundles leave through presigned URLs.
import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as r53r from "aws-cdk-lib/aws-route53resolver";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { RUNNER_IMAGE_PREFIX } from "../src/adapters/microvm/images.js";
import type { AgentMode } from "../src/adapters/microvm/microvm-runner.js";
import { RUNS_PREFIX } from "../src/adapters/artifacts.js";
import { OPERATIONAL_LOG_RETENTION, type OperationalAlarms } from "./operational-alarms.js";
import { SNAPSHOTS_PREFIX } from "../src/adapters/microvm/snapshots.js";
import type { Task } from "../src/core/ports.js";
import type { TargetRepoRegistry } from "../src/core/target-repos.js";
import { TARGET_REPOS } from "../src/config/target-repos.js";
import { createAgentInferenceProfiles, type AgentInferenceProfile } from "./inference-profiles.js";
import { RunnerEgressFirewall } from "./runner-egress-firewall.js";
import { BedrockSpendAlarms } from "./bedrock-spend-alarms.js";

export const RUNNER_TASKS = ["explore", "implement", "review", "rework", "verify"] as const satisfies readonly Task[];
export const AGENT_TASKS = ["explore", "implement", "review", "rework"] as const satisfies readonly Task[];

/** Domains a Run may resolve, besides the factory's artifact bucket. Everything else gets NXDOMAIN. */
export const RUNNER_ALLOWED_DOMAINS = ["registry.npmjs.org", "bedrock-runtime.us-west-2.amazonaws.com"];

/** Services the Runner's execution roles may never use, whatever any policy grants (#3 review, finding 7). */
export const RUNNER_BOUNDARY_DENIED = ["iam:*", "sts:*", "secretsmanager:*", "dynamodb:*", "events:*", "states:*", "scheduler:*", "lambda:*", "s3:*", "kms:*"];

export interface MicrovmRunnerInfraProps {
  readonly artifacts: IBucket;
  /** The runner Lambda's code (the factory's Lambda image, with its entry point). */
  readonly code: lambda.DockerImageCode;
  /** The core Lambda's role: it builds snapshots and terminates Runs the workflow didn't end. */
  readonly coreRole: iam.IRole;
  /**
   * What runs as the agent: Claude Code (the default since #13 put agent egress behind Network Firewall, the #3
   * decision's prerequisite), the stub agent's fixed commit, or the load-test stub (#19).
   */
  readonly agent?: AgentMode;
  /** The Target repo registry, whose models per Task decide which inference profiles exist. Defaults to the factory's. */
  readonly targets?: TargetRepoRegistry;
}

export class MicrovmRunnerInfra extends Construct {
  readonly runnerFunction: lambda.DockerImageFunction;
  readonly executionRoles: Readonly<Record<Task, iam.Role>>;
  readonly buildRole: iam.Role;
  readonly egressConnector: lambda.CfnNetworkConnector;
  readonly vpc: ec2.Vpc;
  /** Environment the core Lambda needs for snapshots and termination. */
  readonly coreEnvironment: Readonly<Record<string, string>>;
  /** The egress VPC's Route 53 Resolver query logs, where DNS Firewall records what it blocks. */
  readonly queryLogs: logs.LogGroup;
  /** One Bedrock spend alarm per inference profile, made by connectOperations. */
  spendAlarms?: BedrockSpendAlarms;
  /** Network Firewall and the Bedrock endpoint, which agent Runs' egress goes through. */
  readonly egressFirewall: RunnerEgressFirewall;
  /** One application inference profile per agent Task and model it may run on. */
  readonly inferenceProfiles: readonly AgentInferenceProfile[];
  #connected = false;

  constructor(scope: Construct, id: string, props: MicrovmRunnerInfraProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const agent = props.agent ?? "claude-code";
    const arn = (service: string, resource: string, region = stack.region) => `arn:${stack.partition}:${service}:${region}:${stack.account}:${resource}`;
    const imageArns = [arn("lambda", `microvm-image:${RUNNER_IMAGE_PREFIX}-*`)];
    // Lambda authorizes per-MicroVM calls (Get, CreateAuthToken, Terminate) against the image the MicroVM started from,
    // so these name Runner images too (seen in us-west-2, 2026-12-03).
    const microvmArns = [arn("lambda", "microvm:*"), ...imageArns];
    const httpIngress = `arn:${stack.partition}:lambda:${stack.region}:aws:network-connector:aws-network-connector:HTTP_INGRESS`;

    // --- logs: the Runner's stdout and stderr go to #14's Runner log group (connectOperations) ---
    const buildLogs = new logs.LogGroup(this, "BuildLogs", {
      logGroupName: `/aws/lambda-microvms/${RUNNER_IMAGE_PREFIX}-build`,
      retention: OPERATIONAL_LOG_RETENTION,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // --- egress VPC: private subnets behind one NAT gateway; AZs named so synth needs no lookup ---
    this.vpc = new ec2.Vpc(this, "EgressVpc", {
      availabilityZones: [`${stack.region}a`, `${stack.region}b`],
      natGateways: 1,
      // The Runner subnets have no route to the NAT gateway of their own: their default route goes to the egress
      // firewall (#13), whose subnet routes to the NAT gateway. Names and order keep #12's subnets and CIDRs.
      subnetConfiguration: [
        { name: "nat", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "runner", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
        { name: "firewall", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 28 },
      ],
      restrictDefaultSecurityGroup: false,
    });
    const vpc = this.vpc as unknown as ec2.IVpc; // aws-cdk-lib's Vpc trips exactOptionalPropertyTypes against its own IVpc
    const runnerSubnets = this.vpc.selectSubnets({ subnetGroupName: "runner" }).subnets;
    const egressSg = new ec2.SecurityGroup(this, "RunnerEgress", {
      vpc,
      allowAllOutbound: false,
      description: "Runner MicroVM egress: HTTPS out, DNS only to the VPC resolver. No ingress.",
    });
    // Domain filtering on 443 is DNS Firewall plus Network Firewall (SNI and resolved IP, ADR-0006). The rule's
    // description still names only DNS Firewall: changing it would rewrite the live rule.
    egressSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "HTTPS (DNS Firewall does the domain filtering)");
    for (const resolver of [ec2.Peer.ipv4(this.vpc.vpcCidrBlock), ec2.Peer.ipv4("169.254.169.253/32")]) {
      egressSg.addEgressRule(resolver, ec2.Port.udp(53), "DNS to the Route 53 Resolver only");
      egressSg.addEgressRule(resolver, ec2.Port.tcp(53), "DNS to the Route 53 Resolver only");
    }
    // S3 stays on the AWS network, and through this VPC reaches only the Run artifacts presigned URLs point at.
    this.vpc.addGatewayEndpoint("ArtifactsEndpoint", {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetGroupName: "runner" }],
    }).addToPolicy(
      new iam.PolicyStatement({
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: [props.artifacts.arnForObjects(`${RUNS_PREFIX}*`)],
      }),
    );

    const operatorRole = new iam.Role(this, "ConnectorOperatorRole", {
      assumedBy: new iam.CompositePrincipal(new iam.ServicePrincipal("lambda.amazonaws.com"), new iam.ServicePrincipal("network-connectors.lambda.amazonaws.com")),
      description: "Lets Lambda manage the Runner egress Network Connector's ENIs.",
    });
    const ec2Arn = (type: string) => arn("ec2", `${type}/*`);
    operatorRole.addToPolicy(new iam.PolicyStatement({ sid: "CreateENI", actions: ["ec2:CreateNetworkInterface"], resources: [ec2Arn("network-interface"), ec2Arn("subnet"), ec2Arn("security-group")] }));
    operatorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "TagENI",
        actions: ["ec2:CreateTags"],
        resources: [ec2Arn("network-interface")],
        conditions: { StringEquals: { "ec2:ManagedResourceOperator": "network-connectors.lambda.amazonaws.com" } },
      }),
    );
    this.egressConnector = new lambda.CfnNetworkConnector(this, "EgressConnector", {
      name: `${RUNNER_IMAGE_PREFIX}-egress`,
      operatorRole: operatorRole.roleArn,
      configuration: {
        vpcEgressConfiguration: {
          subnetIds: runnerSubnets.map((s) => s.subnetId),
          securityGroupIds: [egressSg.securityGroupId],
          networkProtocol: "IPv4",
          associatedComputeResourceTypes: ["MicroVm"],
        },
      },
    });
    this.egressConnector.node.addDependency(operatorRole);

    // --- DNS Firewall: allow the list, NXDOMAIN everything else ---
    const allowed = new r53r.CfnFirewallDomainList(this, "AllowedDomains", {
      name: `${RUNNER_IMAGE_PREFIX}-allowed`,
      domains: [...RUNNER_ALLOWED_DOMAINS, `${props.artifacts.bucketName}.s3.${stack.region}.amazonaws.com`],
    });
    const everything = new r53r.CfnFirewallDomainList(this, "AllDomains", { name: `${RUNNER_IMAGE_PREFIX}-all`, domains: ["*"] });
    const rules = new r53r.CfnFirewallRuleGroup(this, "EgressRules", {
      name: `${RUNNER_IMAGE_PREFIX}-egress`,
      firewallRules: [
        // Trust an allowed name's CNAME chain (S3 answers with s3-r-w.<region>.amazonaws.com), or the BLOCK rule below
        // NXDOMAINs the redirect target. Only names on the allow-list get this; everything else is still blocked.
        { priority: 100, firewallDomainListId: allowed.attrId, action: "ALLOW", firewallDomainRedirectionAction: "TRUST_REDIRECTION_DOMAIN" },
        { priority: 200, firewallDomainListId: everything.attrId, action: "BLOCK", blockResponse: "NXDOMAIN" },
      ],
    });
    new r53r.CfnFirewallRuleGroupAssociation(this, "EgressRulesAssociation", {
      name: `${RUNNER_IMAGE_PREFIX}-egress`,
      firewallRuleGroupId: rules.attrId,
      vpcId: this.vpc.vpcId,
      priority: 101,
      mutationProtection: "DISABLED",
    });
    // DNS Firewall logs what it blocks here; connectOperations alarms on it.
    this.queryLogs = new logs.LogGroup(this, "ResolverQueryLogs", { retention: OPERATIONAL_LOG_RETENTION, removalPolicy: RemovalPolicy.DESTROY });
    const queryLogConfig = new r53r.CfnResolverQueryLoggingConfig(this, "QueryLogging", { destinationArn: this.queryLogs.logGroupArn });
    new r53r.CfnResolverQueryLoggingConfigAssociation(this, "QueryLoggingAssociation", { resolverQueryLogConfigId: queryLogConfig.attrId, resourceId: this.vpc.vpcId });

    // --- inference profiles: one per agent Task and model, so each Task's role can invoke only its own (and spend shows
    //     per Task); the system (cross-region) profile IDs they copy are parameters a human can correct at deploy time ---
    this.inferenceProfiles = createAgentInferenceProfiles(this, props.targets ?? TARGET_REPOS);
    const profilesOf = (task: Task) => this.inferenceProfiles.filter((p) => p.task === task).map((p) => p.profile.attrInferenceProfileArn);

    // --- execution roles: one per Task, under one boundary ---
    const boundary = new iam.ManagedPolicy(this, "RunnerBoundary", {
      description: "Permissions boundary for Runner MicroVM execution roles, which agent code can read (#3 review, finding 7).",
      statements: [
        new iam.PolicyStatement({ sid: "AtMostBedrockAndLogs", actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "logs:CreateLogStream", "logs:PutLogEvents"], resources: ["*"] }),
        new iam.PolicyStatement({ sid: "NeverTheFactorysServices", effect: iam.Effect.DENY, actions: RUNNER_BOUNDARY_DENIED, resources: ["*"] }),
      ],
    });
    const roles = {} as Record<Task, iam.Role>;
    for (const task of RUNNER_TASKS) {
      const role = new iam.Role(this, `${cap(task)}ExecutionRole`, {
        assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
        permissionsBoundary: boundary,
        description: task === "verify" ? "Runner execution role for Verify: runtime logs only, no Bedrock (no agent runs)." : `Runner execution role for ${task}: its own inference profile and runtime logs.`,
        maxSessionDuration: Duration.hours(1),
      });
      if (task !== "verify") {
        const own = profilesOf(task);
        role.addToPolicy(new iam.PolicyStatement({ sid: "InvokeOwnInferenceProfiles", actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"], resources: own }));
        // A profile routes to its model across regions; invoking it needs the models too, but only through these profiles.
        role.addToPolicy(
          new iam.PolicyStatement({
            sid: "InvokeModelsOnlyThroughOwnProfiles",
            actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
            resources: [`arn:${stack.partition}:bedrock:*::foundation-model/*`, `arn:${stack.partition}:bedrock:*:${stack.account}:inference-profile/*`],
            conditions: { StringEquals: { "bedrock:InferenceProfileArn": own } },
          }),
        );
      }
      roles[task] = role;
    }
    this.executionRoles = roles;

    // --- agent egress (#13): Network Firewall to the internet, an interface endpoint for Bedrock ---
    this.egressFirewall = new RunnerEgressFirewall(this, "EgressFirewall", {
      vpc: this.vpc,
      runnerSubnets,
      firewallSubnets: this.vpc.selectSubnets({ subnetGroupName: "firewall" }).subnets,
      natSubnets: this.vpc.publicSubnets,
      runnerSecurityGroup: egressSg,
      dnsFirewallRuleGroupId: rules.attrId,
      bedrockPrincipals: AGENT_TASKS.map((t) => roles[t]),
      bedrockInferenceProfileArns: this.inferenceProfiles.map((p) => p.profile.attrInferenceProfileArn),
      name: `${RUNNER_IMAGE_PREFIX}-egress`,
    });

    // --- snapshot builds: the build role reads the code artifacts and writes build logs, nothing else ---
    this.buildRole = new iam.Role(this, "SnapshotBuildRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: "Lambda MicroVMs build role for Runner snapshots: read the code artifact, write build logs.",
    });
    this.buildRole.addToPolicy(new iam.PolicyStatement({ actions: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"], resources: [buildLogs.logGroupArn, `${buildLogs.logGroupArn}:*`] }));
    props.artifacts.grantRead(this.buildRole, `${SNAPSHOTS_PREFIX}*`);

    // --- the runner Lambda: starts, checks and collects Runs from outside, mints the URLs, never holds a GitHub key ---
    const environment: Record<string, string> = {
      ARTIFACTS_BUCKET: props.artifacts.bucketName,
      ACCOUNT_ID: stack.account,
      EXECUTION_ROLES: stack.toJsonString(Object.fromEntries(RUNNER_TASKS.map((t) => [t, roles[t].roleArn]))),
      MODEL_ARNS: stack.toJsonString(
        Object.fromEntries(AGENT_TASKS.map((t) => [t, Object.fromEntries(this.inferenceProfiles.filter((p) => p.task === t).map((p) => [p.model, p.profile.attrInferenceProfileArn]))])),
      ),
      EGRESS_CONNECTOR_ARN: this.egressConnector.attrArn,
      INGRESS_CONNECTOR_ARN: httpIngress,
      AGENT_MODE: agent,
    };
    this.runnerFunction = new lambda.DockerImageFunction(this, "RunnerFunction", {
      description: "Runner control: starts each Run's MicroVM, drives it from outside, and collects its results. Holds no GitHub credential.",
      code: props.code,
      architecture: lambda.Architecture.X86_64,
      memorySize: 1024,
      timeout: Duration.minutes(5),
      logGroup: new logs.LogGroup(this, "RunnerLogs", { retention: OPERATIONAL_LOG_RETENTION, removalPolicy: RemovalPolicy.DESTROY }),
      environment,
    });
    const runnerRole = this.runnerFunction.role!;
    runnerRole.addToPrincipalPolicy(new iam.PolicyStatement({ sid: "RunFromSnapshots", actions: ["lambda:RunMicrovm"], resources: imageArns }));
    runnerRole.addToPrincipalPolicy(new iam.PolicyStatement({ sid: "DriveRuns", actions: ["lambda:GetMicrovm", "lambda:CreateMicrovmAuthToken", "lambda:TerminateMicrovm"], resources: microvmArns }));
    runnerRole.addToPrincipalPolicy(new iam.PolicyStatement({ sid: "UseTheRunnerConnectors", actions: ["lambda:PassNetworkConnector"], resources: [this.egressConnector.attrArn, httpIngress] }));
    runnerRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "PassRunnerRoles",
        actions: ["iam:PassRole"],
        resources: RUNNER_TASKS.map((t) => roles[t].roleArn),
        conditions: { StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" } },
      }),
    );
    // Reads start requests and seeds, writes its own state and results, and signs the Runner's one-key URLs.
    props.artifacts.grantRead(runnerRole, `${RUNS_PREFIX}*`);
    props.artifacts.grantPut(runnerRole, `${RUNS_PREFIX}*`);

    // --- the core Lambda: builds snapshots, finds the current one for each Run, terminates swept Runs ---
    const coreRole = props.coreRole;
    coreRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ sid: "BuildRunnerSnapshots", actions: ["lambda:UpdateMicrovmImage", "lambda:GetMicrovmImage", "lambda:GetMicrovmImageVersion", "lambda:ListMicrovmImageVersions", "lambda:DeleteMicrovmImageVersion"], resources: [...imageArns, `${imageArns[0]}:*`] }),
    );
    // Lambda authorizes CreateMicrovmImage against resource *, not the image ARN. The image runs only as the build role below.
    coreRole.addToPrincipalPolicy(new iam.PolicyStatement({ sid: "CreateRunnerSnapshots", actions: ["lambda:CreateMicrovmImage"], resources: ["*"] }));
    // Image builds run on Lambda's default egress, outside the DNS Firewall (an accepted risk, ADR-0005), and passing it needs this.
    const internetEgress = `arn:${stack.partition}:lambda:${stack.region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`;
    coreRole.addToPrincipalPolicy(new iam.PolicyStatement({ sid: "BuildOnDefaultEgress", actions: ["lambda:PassNetworkConnector"], resources: [internetEgress] }));
    coreRole.addToPrincipalPolicy(new iam.PolicyStatement({ sid: "TerminateRuns", actions: ["lambda:TerminateMicrovm"], resources: microvmArns }));
    coreRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ sid: "PassSnapshotBuildRole", actions: ["iam:PassRole"], resources: [this.buildRole.roleArn], conditions: { StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" } } }),
    );
    props.artifacts.grantReadWrite(coreRole, `${SNAPSHOTS_PREFIX}*`);
    this.coreEnvironment = { ACCOUNT_ID: stack.account, SNAPSHOT_BUILD_ROLE_ARN: this.buildRole.roleArn, SNAPSHOT_BUILD_LOG_GROUP: buildLogs.logGroupName };
  }

  /**
   * Connects the Runner to #14's operations, once the Run workflow (and so OperationalAlarms) exists:
   * - the MicroVMs' own logs, and the runner Lambda's copy of each job's stdout and stderr, go to the Runner log group,
   *   which only these roles may write and nothing alarms on; the execution roles may write logs nowhere else;
   * - DNS Firewall's query logs and Network Firewall's alert logs feed the blocked-egress alarm;
   * - each inference profile gets a Bedrock spend alarm on the same topic.
   */
  connectOperations(operations: OperationalAlarms): void {
    if (this.#connected) throw new Error("the Runner is already connected to operations");
    this.#connected = true;
    const runnerLogs = operations.runnerLogs;
    const write = () => new iam.PolicyStatement({ actions: ["logs:CreateLogStream", "logs:PutLogEvents"], resources: [runnerLogs.logGroupArn, `${runnerLogs.logGroupArn}:*`] });
    for (const role of Object.values(this.executionRoles)) role.addToPolicy(write());
    this.runnerFunction.role!.addToPrincipalPolicy(write());
    this.runnerFunction.addEnvironment("RUNTIME_LOG_GROUP", runnerLogs.logGroupName);
    this.runnerFunction.addEnvironment("RUNNER_LOG_GROUP", runnerLogs.logGroupName);
    operations.watchDnsFirewallQueryLogs(this.queryLogs);
    operations.watchNetworkFirewallAlertLogs(this.egressFirewall.alertLogs);
    this.spendAlarms = new BedrockSpendAlarms(this, "BedrockSpend", { profiles: this.inferenceProfiles, topic: operations.topic });
  }
}

function cap(s: string): string {
  return s[0]!.toUpperCase() + s.slice(1);
}
