// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Runner's egress for agent Runs (#13, ADR-0006): AWS Network Firewall between the Runner subnets and the NAT
// gateway, and a VPC interface endpoint for Bedrock, so model traffic never leaves the AWS network.
//
// What the #3 security review (finding 8) asks of it, and how:
// - Default deny. The firewall's stateful engine runs in strict order and drops every established flow no rule passes.
// - TLS SNI domain filtering, and no direct-IP bypass. The only pass rule is a domain allow-list matched on both the TLS
//   SNI and the domain the Route 53 Resolver resolved the destination IP for (resolved-IP validation, tied to the egress
//   VPC's DNS Firewall rule group). A connection to a bare IP has no allowed SNI, and one that forges an allowed SNI
//   towards some other IP fails the resolved-domain check, so both are dropped.
// - Alerts. Every blocked connection is written to the firewall's alert log, which feeds the blocked-egress alarm.
// - Bedrock through an interface endpoint with private DNS: the Runner reaches it inside the VPC, the firewall never
//   sees it, and the internet allow-list holds only what agents fetch from the internet (the npm registry).
import { RemovalPolicy, Fn, Stack } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as nfw from "aws-cdk-lib/aws-networkfirewall";
import { Construct } from "constructs";
import { OPERATIONAL_LOG_RETENTION } from "./operational-alarms.js";

/** What agents may reach on the internet, through the firewall. Bedrock and S3 stay inside the VPC, on endpoints. */
export const RUNNER_INTERNET_ALLOW_LIST = ["registry.npmjs.org"];

export interface RunnerEgressFirewallProps {
  readonly vpc: ec2.Vpc;
  /** Where the MicroVMs' egress ENIs live. Their default route goes to the firewall. */
  readonly runnerSubnets: readonly ec2.ISubnet[];
  /** One subnet per Runner zone, routed to the NAT gateway, for that zone's firewall endpoint. */
  readonly firewallSubnets: readonly ec2.ISubnet[];
  /** The NAT gateway's subnets: their return traffic to each Runner subnet goes back through that subnet's firewall. */
  readonly natSubnets: readonly ec2.ISubnet[];
  /** The MicroVMs' security group, the only source the Bedrock endpoint admits. */
  readonly runnerSecurityGroup: ec2.ISecurityGroup;
  /** The egress VPC's DNS Firewall rule group: only resolutions in VPCs associated with it count for resolved-IP validation. */
  readonly dnsFirewallRuleGroupId: string;
  /** The roles that may invoke Bedrock through the endpoint: the agent Tasks' execution roles. */
  readonly bedrockPrincipals: readonly iam.IRole[];
  /** The agent Tasks' application inference profiles: the only profiles the endpoint lets anyone invoke. */
  readonly bedrockInferenceProfileArns: readonly string[];
  readonly name: string;
}

export class RunnerEgressFirewall extends Construct {
  /** One per Runner subnet, in its zone, in the order of `runnerSubnets`. */
  readonly firewalls: readonly nfw.CfnFirewall[];
  /** Network Firewall's alert log: every connection it blocks. Feed it to OperationalAlarms.watchNetworkFirewallAlertLogs. */
  readonly alertLogs: logs.LogGroup;
  readonly bedrockEndpoint: ec2.InterfaceVpcEndpoint;

  constructor(scope: Construct, id: string, props: RunnerEgressFirewallProps) {
    super(scope, id);
    const stack = Stack.of(this);

    // --- the rules: npm only, matched on SNI and on how its IP was resolved; everything else dropped and alerted ---
    const allowList = new nfw.CfnRuleGroup(this, "AllowList", {
      ruleGroupName: `${props.name}-allow`,
      type: "STATEFUL",
      capacity: 100,
      description: "Runner egress: the domains agents may reach on the internet. SNI and resolved IP must both match.",
      ruleGroup: {
        rulesSource: {
          rulesSourceList: { generatedRulesType: "ALLOWLIST", targetTypes: ["TLS_SNI", "AWS_ROUTE_53_RESOLVED_DOMAIN"], targets: [...RUNNER_INTERNET_ALLOW_LIST] },
        },
        statefulRuleOptions: { ruleOrder: "STRICT_ORDER" },
      },
    });
    const policy = new nfw.CfnFirewallPolicy(this, "Policy", {
      firewallPolicyName: `${props.name}-policy`,
      description: "Runner egress: default deny, domain allow-list by TLS SNI and resolved IP.",
      firewallPolicy: {
        statelessDefaultActions: ["aws:forward_to_sfe"],
        statelessFragmentDefaultActions: ["aws:forward_to_sfe"],
        statefulEngineOptions: { ruleOrder: "STRICT_ORDER", streamExceptionPolicy: "DROP" },
        statefulRuleGroupReferences: [{ resourceArn: allowList.attrRuleGroupArn, priority: 100 }],
        // Default deny: whatever no rule passed is dropped once established, and alerted on.
        statefulDefaultActions: ["aws:drop_established", "aws:alert_established"],
        // No TLS session holding: Network Firewall only allows it with a TLS inspection configuration, and the factory
        // never decrypts. A flow's first data packet (the ClientHello, which carries the SNI) is what the strict-order
        // engine judges, so a flow no rule passes is dropped before any payload leaves.
        // Resolved-IP validation, which the allow-list's AWS_ROUTE_53_RESOLVED_DOMAIN target needs. The policy-level
        // check only tags flows (ALERT): the allow-list and the default action do the dropping, so every block is
        // a stateful drop that reaches the alert log, and the alarm.
        route53ResolvedIpValidation: { action: "ALERT", dnsExpiryExceptionPolicy: "CONTINUE", dnsFirewallRuleGroupId: props.dnsFirewallRuleGroupId },
      },
    });
    // --- one firewall per Runner zone: resolved-IP validation only holds when a client reaches the firewall endpoint in
    //     its own zone (a cross-zone connection fails it as unresolved). One endpoint each, so its ID is unambiguous:
    //     EndpointIds lists a firewall's endpoints as "<az>:<vpce-id>" in no particular order. ---
    this.alertLogs = new logs.LogGroup(this, "AlertLogs", { retention: OPERATIONAL_LOG_RETENTION, removalPolicy: RemovalPolicy.DESTROY });
    this.firewalls = props.runnerSubnets.map((subnet, i) => {
      const zone = props.firewallSubnets.find((f) => f.availabilityZone === subnet.availabilityZone);
      if (!zone) throw new Error(`no firewall subnet in ${subnet.availabilityZone}, where a Runner subnet is`);
      const suffix = String.fromCharCode(97 + i);
      const firewall = new nfw.CfnFirewall(this, i === 0 ? "Firewall" : `Firewall${i}`, {
        firewallName: `${props.name}-${suffix}`,
        description: `Runner egress firewall (#13), for the Runner subnet in ${subnet.availabilityZone}.`,
        vpcId: props.vpc.vpcId,
        firewallPolicyArn: policy.attrFirewallPolicyArn,
        subnetMappings: [{ subnetId: zone.subnetId }],
        // Deleting a firewall or moving its subnet takes a deploy that first turns protection off (ADR-0006). The policy
        // stays changeable, so an allow-list edit is still one reviewed deploy.
        deleteProtection: true,
        subnetChangeProtection: true,
        firewallPolicyChangeProtection: false,
      });
      // Alert logs: every blocked connection, for the blocked-egress alarm. One group for every zone's firewall.
      new nfw.CfnLoggingConfiguration(this, i === 0 ? "Logging" : `Logging${i}`, {
        firewallArn: firewall.attrFirewallArn,
        loggingConfiguration: {
          logDestinationConfigs: [{ logType: "ALERT", logDestinationType: "CloudWatchLogs", logDestination: { logGroup: this.alertLogs.logGroupName } }],
        },
      });

      // Routes: the Runner subnet -> its zone's firewall -> NAT gateway -> internet, and the way back through it too.
      const endpointId = Fn.select(1, Fn.split(":", Fn.select(0, firewall.attrEndpointIds)));
      const returns = props.natSubnets.map(
        (nat, j) => new ec2.CfnRoute(this, `ReturnRoute${i}x${j}`, { routeTableId: nat.routeTable.routeTableId, destinationCidrBlock: subnet.ipv4CidrBlock, vpcEndpointId: endpointId }),
      );
      // The default route is the subnet's own "DefaultRoute", the one #12 pointed at the NAT gateway: the same logical
      // ID, so a stack update repoints it in place (a second 0.0.0.0/0 route would collide with it). It moves only once
      // the return routes exist, so traffic is never routed through the firewall one way only.
      (subnet as ec2.Subnet).addRoute("DefaultRoute", { routerType: ec2.RouterType.VPC_ENDPOINT, routerId: endpointId, destinationCidrBlock: "0.0.0.0/0" });
      const route = subnet.node.findChild("DefaultRoute") as ec2.CfnRoute;
      for (const r of returns) route.addDependency(r);
      return firewall;
    });

    // --- Bedrock inside the VPC: only the Runner reaches the endpoint, and only agent roles may invoke through it ---
    const endpointSg = new ec2.SecurityGroup(this, "BedrockEndpointSg", {
      vpc: props.vpc as unknown as ec2.IVpc,
      allowAllOutbound: false,
      description: "Bedrock runtime endpoint: HTTPS from Runner MicroVMs only.",
    });
    endpointSg.addIngressRule(props.runnerSecurityGroup, ec2.Port.tcp(443), "HTTPS from Runner MicroVMs");
    this.bedrockEndpoint = props.vpc.addInterfaceEndpoint("BedrockRuntime", {
      service: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      privateDnsEnabled: true,
      subnets: { subnets: [...props.runnerSubnets] },
      securityGroups: [endpointSg],
      open: false,
    });
    this.bedrockEndpoint.addToPolicy(
      new iam.PolicyStatement({
        sid: "AgentRolesInvokeOnly",
        principals: [new iam.AnyPrincipal()],
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        // The factory's own application profiles, plus the system profiles and models they route to across regions.
        // The roles' own policies narrow this to each Task's profiles; this keeps the endpoint from serving anything else.
        resources: [
          ...props.bedrockInferenceProfileArns,
          `arn:${stack.partition}:bedrock:*::foundation-model/*`,
          `arn:${stack.partition}:bedrock:*:${stack.account}:inference-profile/*`,
        ],
        conditions: { ArnEquals: { "aws:PrincipalArn": props.bedrockPrincipals.map((r) => r.roleArn) }, StringEquals: { "aws:PrincipalAccount": stack.account } },
      }),
    );
  }
}
