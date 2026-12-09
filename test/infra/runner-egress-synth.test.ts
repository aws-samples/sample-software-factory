// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Agent Runs' egress (#13, ADR-0006), from the synthesized factory stack: Network Firewall with default deny and a
// domain allow-list matched on TLS SNI and on the resolved IP, so a direct-IP connection is blocked; its alert log on
// the blocked-egress alarm; and Bedrock on a VPC interface endpoint.
import { App } from "aws-cdk-lib";
import { beforeAll, describe, expect, it } from "vitest";
import { Template } from "aws-cdk-lib/assertions";
import { FactoryStack } from "../../infra/factory-stack.js";
import { RUNNER_INTERNET_ALLOW_LIST } from "../../infra/runner-egress-firewall.js";

type Resource = { Type: string; Properties?: Record<string, any> };
let resources: Record<string, Resource>;
const json = (v: unknown) => JSON.stringify(v);
const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const one = (type: string) => {
  const found = ofType(type);
  expect(found, type).toHaveLength(1);
  return found[0]!;
};
const subnetsOf = (group: string) => ofType("AWS::EC2::Subnet").filter(([id]) => id.startsWith(`RunnerEgressVpc${group}Subnet`)).map(([id]) => id);
const routeTableOf = (subnetId: string) => ofType("AWS::EC2::SubnetRouteTableAssociation").find(([, a]) => json(a.Properties!.SubnetId) === json({ Ref: subnetId }))![1].Properties!.RouteTableId;
const routesIn = (routeTable: unknown) => ofType("AWS::EC2::Route").filter(([, r]) => json(r.Properties!.RouteTableId) === json(routeTable)).map(([, r]) => r.Properties!);

beforeAll(() => {
  const template = Template.fromStack(new FactoryStack(new App(), "SoftwareFactory", { env: { account: "111111111111", region: "us-west-2" } }));
  resources = (template.toJSON() as { Resources: Record<string, Resource> }).Resources;
});

describe("Agent egress goes through Network Firewall", () => {
  const az = (subnetId: string) => json(resources[subnetId]!.Properties!.AvailabilityZone);
  /** The firewall whose one endpoint is in `subnetId`'s zone, and that endpoint's ID as the template reads it. */
  const firewallIn = (subnetId: string) => {
    const [firewallSubnet] = subnetsOf("firewall").filter((f) => az(f) === az(subnetId));
    const found = ofType("AWS::NetworkFirewall::Firewall").filter(([, f]) => json(f.Properties!.SubnetMappings) === json([{ SubnetId: { Ref: firewallSubnet } }]));
    expect(found, `a firewall in ${az(subnetId)}`).toHaveLength(1);
    const [id] = found[0]!;
    return { id, firewallSubnet: firewallSubnet!, endpoint: { "Fn::Select": [1, { "Fn::Split": [":", { "Fn::Select": [0, { "Fn::GetAtt": [id, "EndpointIds"] }] }] }] } };
  };

  it("has one firewall per Runner zone, each with one endpoint in its zone's firewall subnet, all on one policy", () => {
    const firewalls = ofType("AWS::NetworkFirewall::Firewall");
    expect(firewalls).toHaveLength(subnetsOf("runner").length);
    for (const [, f] of firewalls) expect(f.Properties!.SubnetMappings).toHaveLength(1);
    const [policyId] = one("AWS::NetworkFirewall::FirewallPolicy");
    for (const [, f] of firewalls) expect(f.Properties!.FirewallPolicyArn).toEqual({ "Fn::GetAtt": [policyId, "FirewallPolicyArn"] });
  });

  it("protects each firewall from deletion and from moving subnets, but leaves its policy changeable for allow-list edits", () => {
    for (const [, f] of ofType("AWS::NetworkFirewall::Firewall")) {
      expect(f.Properties).toMatchObject({ DeleteProtection: true, SubnetChangeProtection: true, FirewallPolicyChangeProtection: false });
    }
  });

  it("routes each Runner subnet's internet traffic to the firewall endpoint in its own zone only (resolved-IP validation fails across zones)", () => {
    expect(subnetsOf("runner")).toHaveLength(2);
    for (const subnet of subnetsOf("runner")) {
      const routes = routesIn(routeTableOf(subnet));
      expect(routes.filter((r) => r.DestinationCidrBlock === "0.0.0.0/0")).toEqual([expect.objectContaining({ VpcEndpointId: firewallIn(subnet).endpoint })]);
      for (const r of routes) {
        expect(r.NatGatewayId).toBeUndefined();
        expect(r.GatewayId).toBeUndefined();
      }
    }
  });

  it("repoints #12's default route of each Runner subnet in place, once the return routes exist, so a stack update needs no second 0.0.0.0/0 route", () => {
    for (const subnet of subnetsOf("runner")) {
      const table = routeTableOf(subnet);
      const defaults = ofType("AWS::EC2::Route").filter(([, r]) => json(r.Properties!.RouteTableId) === json(table) && r.Properties!.DestinationCidrBlock === "0.0.0.0/0");
      expect(defaults).toHaveLength(1);
      const [id, route] = defaults[0]! as [string, Resource & { DependsOn?: string[] }];
      expect(id.startsWith(subnet.replace(/Subnet[0-9A-F]{8}$/, "DefaultRoute"))).toBe(true);
      const returns = ofType("AWS::EC2::Route").filter(([, r]) => json(r.Properties!.DestinationCidrBlock) === json(resources[subnet]!.Properties!.CidrBlock)).map(([rid]) => rid);
      expect(returns.length).toBeGreaterThan(0);
      for (const r of returns) expect(route.DependsOn).toContain(r);
    }
  });

  it("routes the firewall subnets to the NAT gateway, and sends each Runner subnet's return traffic back through its own zone's firewall", () => {
    for (const subnet of subnetsOf("runner")) {
      const { firewallSubnet, endpoint } = firewallIn(subnet);
      expect(routesIn(routeTableOf(firewallSubnet)).find((r) => r.DestinationCidrBlock === "0.0.0.0/0")).toHaveProperty("NatGatewayId");
      for (const nat of subnetsOf("nat")) {
        const back = routesIn(routeTableOf(nat)).filter((r) => json(r.DestinationCidrBlock) === json(resources[subnet]!.Properties!.CidrBlock));
        expect(back).toEqual([expect.objectContaining({ VpcEndpointId: endpoint })]);
      }
    }
  });

  it("denies by default: strict rule order, every established flow no rule passes is dropped and alerted on", () => {
    const [, policy] = one("AWS::NetworkFirewall::FirewallPolicy");
    const p = policy.Properties!.FirewallPolicy;
    expect(p.StatelessDefaultActions).toEqual(["aws:forward_to_sfe"]);
    expect(p.StatelessFragmentDefaultActions).toEqual(["aws:forward_to_sfe"]);
    expect(p.StatefulEngineOptions).toEqual({ RuleOrder: "STRICT_ORDER", StreamExceptionPolicy: "DROP" });
    expect(p.StatefulDefaultActions).toEqual(["aws:drop_established", "aws:alert_established"]);
    // Session holding needs a TLS inspection configuration, which the factory doesn't use (it never decrypts).
    expect(p.EnableTLSSessionHolding).toBeUndefined();
    expect(p.TLSInspectionConfigurationArn).toBeUndefined();
    expect(p.StatelessRuleGroupReferences).toBeUndefined();
  });

  it("passes only the npm registry, matched on both TLS SNI and the domain its IP was resolved for, so a direct-IP or forged-SNI connection is dropped", () => {
    const [ruleGroupId, ruleGroup] = one("AWS::NetworkFirewall::RuleGroup");
    expect(ruleGroup.Properties!.Type).toBe("STATEFUL");
    const list = ruleGroup.Properties!.RuleGroup.RulesSource.RulesSourceList;
    expect(list.GeneratedRulesType).toBe("ALLOWLIST");
    expect([...list.TargetTypes].sort()).toEqual(["AWS_ROUTE_53_RESOLVED_DOMAIN", "TLS_SNI"]);
    expect(list.Targets).toEqual(RUNNER_INTERNET_ALLOW_LIST);
    expect(RUNNER_INTERNET_ALLOW_LIST).toEqual(["registry.npmjs.org"]);
    expect(json(list.Targets)).not.toMatch(/github|bedrock|amazonaws|^\.|\*/);
    expect(ruleGroup.Properties!.RuleGroup.StatefulRuleOptions).toEqual({ RuleOrder: "STRICT_ORDER" });

    const [, policy] = one("AWS::NetworkFirewall::FirewallPolicy");
    const p = policy.Properties!.FirewallPolicy;
    expect(p.StatefulRuleGroupReferences).toEqual([{ ResourceArn: { "Fn::GetAtt": [ruleGroupId, "RuleGroupArn"] }, Priority: 100 }]);
    // Resolved-IP validation counts only resolutions in the egress VPC, through its DNS Firewall rule group.
    const [dnsRulesId] = one("AWS::Route53Resolver::FirewallRuleGroup");
    expect(p.Route53ResolvedIPValidation).toMatchObject({ DNSFirewallRuleGroupId: { "Fn::GetAtt": [dnsRulesId, "Id"] } });
    const [, association] = one("AWS::Route53Resolver::FirewallRuleGroupAssociation");
    expect(association.Properties!.FirewallRuleGroupId).toEqual({ "Fn::GetAtt": [dnsRulesId, "Id"] });
  });

  it("logs every blocked connection for 30 days, and alarms on it through the blocked-egress alarm", () => {
    const loggings = ofType("AWS::NetworkFirewall::LoggingConfiguration");
    const firewalls = ofType("AWS::NetworkFirewall::Firewall").map(([id]) => ({ "Fn::GetAtt": [id, "FirewallArn"] }));
    expect(loggings.map(([, l]) => json(l.Properties!.FirewallArn)).sort()).toEqual(firewalls.map((f) => json(f)).sort());
    const destinations = loggings.flatMap(([, l]) => l.Properties!.LoggingConfiguration.LogDestinationConfigs);
    for (const d of destinations) expect(d).toMatchObject({ LogType: "ALERT", LogDestinationType: "CloudWatchLogs" });
    const alertLogsId = destinations[0].LogDestination.logGroup.Ref as string;
    for (const d of destinations) expect(d.LogDestination.logGroup).toEqual({ Ref: alertLogsId });
    expect(resources[alertLogsId]!.Properties!.RetentionInDays).toBe(30);

    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => json(f.Properties).includes("BlockedEgressConnections"))!;
    expect(filter.Properties!.LogGroupName).toEqual({ Ref: alertLogsId });
    expect(filter.Properties!.FilterPattern).toBe('{ $.event.alert.action = "blocked" }');
    const alarms = ofType("AWS::CloudWatch::Alarm").filter(([id]) => id.includes("BlockedEgressAlarm"));
    expect(alarms).toHaveLength(1);
    expect(json(alarms[0]![1].Properties!.Metrics)).toContain("BlockedEgressConnections");
    expect(json(alarms[0]![1].Properties!.AlarmActions)).toContain("OperationsAlarmTopic");
  });
});

describe("Bedrock traffic stays in the VPC", () => {
  const endpoints = () => ofType("AWS::EC2::VPCEndpoint").filter(([, e]) => e.Properties!.VpcEndpointType === "Interface");

  it("goes through one interface endpoint, for the Bedrock runtime, with private DNS, in the Runner subnets", () => {
    expect(endpoints()).toHaveLength(1);
    const [, endpoint] = endpoints()[0]!;
    expect(json(endpoint.Properties!.ServiceName)).toContain("bedrock-runtime");
    expect(endpoint.Properties!.PrivateDnsEnabled).toBe(true);
    expect(endpoint.Properties!.SubnetIds.map((s: { Ref: string }) => s.Ref).sort()).toEqual(subnetsOf("runner").sort());
  });

  it("admits only the agent Tasks' execution roles, to invoke models only; Verify's role can't use it", () => {
    const [, endpoint] = endpoints()[0]!;
    const statements = endpoint.Properties!.PolicyDocument.Statement as { Effect: string; Action: string[]; Condition: Record<string, Record<string, unknown>> }[];
    expect(statements).toHaveLength(1);
    expect(statements[0]!.Effect).toBe("Allow");
    expect([...statements[0]!.Action].sort()).toEqual(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]);
    const principals = json(statements[0]!.Condition.ArnEquals!["aws:PrincipalArn"]);
    for (const task of ["Explore", "Implement", "Review", "Rework"]) expect(principals).toContain(`Runner${task}ExecutionRole`);
    expect(principals).not.toContain("RunnerVerifyExecutionRole");
  });

  it("admits invocations of the factory's own inference profiles and the models they route to, not any Bedrock resource", () => {
    const [, endpoint] = endpoints()[0]!;
    const [statement] = endpoint.Properties!.PolicyDocument.Statement as { Resource: unknown[] }[];
    const resourcesJson = statement!.Resource.map((r) => json(r));
    expect(resourcesJson).not.toContain('"*"');
    const profiles = ofType("AWS::Bedrock::ApplicationInferenceProfile").map(([id]) => json({ "Fn::GetAtt": [id, "InferenceProfileArn"] }));
    expect(profiles.length).toBeGreaterThan(0);
    for (const p of profiles) expect(resourcesJson).toContain(p);
    const patterns = resourcesJson.filter((r) => !profiles.includes(r)).join(" ");
    expect(patterns).toContain("::foundation-model/*");
    expect(patterns).toContain(":inference-profile/*");
    expect(patterns).not.toContain("application-inference-profile/*");
  });

  it("is resolvable by the Runner (the DNS allow-list keeps the Bedrock runtime name), and is off the internet allow-list", () => {
    const [, allowList] = ofType("AWS::Route53Resolver::FirewallDomainList").find(([id]) => id.includes("AllowedDomains"))!;
    expect(allowList.Properties!.Domains).toContain("bedrock-runtime.us-west-2.amazonaws.com");
    expect(RUNNER_INTERNET_ALLOW_LIST.some((d) => d.includes("bedrock"))).toBe(false);
  });
});
