// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The factory's operational alarms (#14), synthesized on their own: every alarm's source is outside the Runner.
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DEFERRED_WRITES_PERIODS,
  INTAKE_BEHIND_PERIODS,
  METRICS_NAMESPACE,
  OperationalAlarms,
  STARVED_QUEUE_MINUTES,
  WRITE_BUDGET_ALARM_PERCENT,
  WRITE_BUDGET_ALARM_PERIODS,
} from "../../infra/operational-alarms.js";

type Resource = { Type: string; Properties?: Record<string, unknown>; Condition?: string };

function build(withDnsFirewall: boolean, extend?: (stack: Stack, ops: OperationalAlarms) => void) {
  const stack = new Stack(new App(), "Ops", { env: { account: "111111111111", region: "us-west-2" } });
  const coreLogs = new logs.LogGroup(stack, "CoreLogs");
  const workflow = new sfn.StateMachine(stack, "Workflow", { definitionBody: sfn.DefinitionBody.fromChainable(new sfn.Pass(stack, "P")) });
  const dnsFirewallQueryLogs = withDnsFirewall ? new logs.LogGroup(stack, "DnsFirewallQueryLogs") : undefined;
  const ops = new OperationalAlarms(stack, "Operations", { coreLogs, workflow, ...(dnsFirewallQueryLogs ? { dnsFirewallQueryLogs } : {}) });
  extend?.(stack, ops);
  const template = Template.fromStack(stack);
  const json = template.toJSON() as { Resources: Record<string, Resource>; Parameters: Record<string, { Default?: string }>; Conditions: Record<string, unknown> };
  const ofType = (type: string) => Object.entries(json.Resources).filter(([, r]) => r.Type === type);
  const idOf = (construct: { node: { defaultChild?: unknown } }) => stack.getLogicalId(construct.node.defaultChild as never);
  return { stack, ops, template, json, ofType, idOf, coreLogs, workflow, dnsFirewallQueryLogs };
}

/** Synthesized once per variant: synth is slow, and these tests only read the template. */
const synthesized = new Map<boolean, ReturnType<typeof build>>();
function synth(withDnsFirewall: boolean) {
  if (!synthesized.has(withDnsFirewall)) synthesized.set(withDnsFirewall, build(withDnsFirewall));
  return synthesized.get(withDnsFirewall)!;
}

beforeAll(() => {
  synth(true);
  synth(false);
}, 60_000);

const alarmBy = (ofType: ReturnType<typeof build>["ofType"], name: string) => {
  const found = ofType("AWS::CloudWatch::Alarm").find(([id]) => id.includes(name));
  if (!found) throw new Error(`no ${name} alarm`);
  return found[1].Properties!;
};

/** One alarm over both blocked-egress sources: DNS Firewall's blocked queries and Network Firewall's blocked connections. */
function expectBlockedEgressAlarm(alarm: Record<string, unknown>) {
  expect(alarm).toMatchObject({ Threshold: 1, ComparisonOperator: "GreaterThanOrEqualToThreshold", TreatMissingData: "notBreaching", EvaluationPeriods: 1 });
  const metrics = alarm.Metrics as { Id: string; Expression?: string; ReturnData?: boolean; MetricStat?: { Metric: { Namespace: string; MetricName: string }; Stat: string; Period: number } }[];
  const stats = metrics.filter((m) => m.MetricStat).map((m) => m.MetricStat!);
  expect(stats.map((m) => [m.Metric.Namespace, m.Metric.MetricName, m.Stat, m.Period]).sort()).toEqual([
    [METRICS_NAMESPACE, "BlockedEgressConnections", "Sum", 300],
    [METRICS_NAMESPACE, "BlockedEgressQueries", "Sum", 300],
  ]);
  expect(metrics.find((m) => m.Expression)!.Expression).toMatch(/FILL\(\w+, 0\) \+ FILL\(\w+, 0\)/);
}

describe("operational alarms", () => {
  it("send every alarm to one encrypted SNS topic that only CloudWatch publishes to, over TLS", () => {
    const { json, ofType, idOf, ops } = synth(true);
    const topicId = idOf(ops.topic);
    const alarms = ofType("AWS::CloudWatch::Alarm");
    expect(alarms).toHaveLength(9);
    for (const [, alarm] of alarms) expect(alarm.Properties!.AlarmActions).toEqual([{ Ref: topicId }]);

    const [[, topic]] = ofType("AWS::SNS::Topic") as [[string, Resource]];
    const keyId = (topic.Properties!.KmsMasterKeyId as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
    expect(json.Resources[keyId]!.Properties).toMatchObject({ EnableKeyRotation: true });
    const keyStatements = (json.Resources[keyId]!.Properties!.KeyPolicy as { Statement: { Principal: unknown; Action: unknown }[] }).Statement;
    expect(keyStatements).toContainEqual(
      expect.objectContaining({ Principal: { Service: "cloudwatch.amazonaws.com" }, Action: ["kms:Decrypt", "kms:GenerateDataKey*"] }),
    );

    const [[, policy]] = ofType("AWS::SNS::TopicPolicy") as [[string, Resource]];
    const statements = (policy.Properties!.PolicyDocument as { Statement: { Effect: string; Principal: unknown; Action: unknown; Condition?: unknown }[] }).Statement;
    const allows = statements.filter((s) => s.Effect === "Allow");
    expect(allows).toEqual([expect.objectContaining({ Principal: { Service: "cloudwatch.amazonaws.com" }, Action: "sns:Publish" })]);
    expect(allows[0]!.Condition).toEqual({ StringEquals: { "aws:SourceAccount": "111111111111" } });
    expect(statements).toContainEqual(expect.objectContaining({ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } }));
  });

  it("grants no IAM principal sns:Publish: the alarms are the topic's only publishers", () => {
    const { ofType } = synth(true);
    for (const [, p] of ofType("AWS::IAM::Policy")) expect(JSON.stringify(p.Properties!.PolicyDocument)).not.toContain("sns:Publish");
  });

  it("subscribes an operator's email only when one is given at deploy time, never a hard-coded address", () => {
    const { json, ofType } = synth(false);
    expect(json.Parameters.AlarmEmail).toMatchObject({ Type: "String", Default: "" });
    const [[, subscription]] = ofType("AWS::SNS::Subscription") as [[string, Resource]];
    expect(subscription.Properties).toMatchObject({ Protocol: "email", Endpoint: { Ref: "AlarmEmail" } });
    expect(json.Conditions[subscription.Condition!]).toEqual({ "Fn::Not": [{ "Fn::Equals": [{ Ref: "AlarmEmail" }, ""] }] });
    expect(JSON.stringify(json)).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
  });

  it("counts each Run's recorded outcome from the core's log group only, by outcome", () => {
    const { ofType, stack, coreLogs } = synth(true);
    const filters = ofType("AWS::Logs::MetricFilter").filter(([, f]) => JSON.stringify(f.Properties!.MetricTransformations).includes("RunOutcomes"));
    expect(filters).toHaveLength(1);
    expect(filters[0]![1].Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ $.message.event = "run-outcome" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "RunOutcomes", MetricValue: "1", Dimensions: [{ Key: "Outcome", Value: "$.message.outcome" }], Unit: "Count" }],
    });
  });

  it("alarms on a failed Run: an outcome the core recorded as failed, a Run retried after its end failed again, or a Run workflow execution that failed, timed out or was aborted", () => {
    const { ofType, stack, workflow } = synth(false);
    const alarm = alarmBy(ofType, "FailedRun");
    expect(alarm).toMatchObject({ ComparisonOperator: "GreaterThanOrEqualToThreshold", Threshold: 1, EvaluationPeriods: 1, TreatMissingData: "notBreaching" });
    const all = alarm.Metrics as { Id: string; Expression?: string; MetricStat?: { Metric: { Namespace: string; MetricName: string; Dimensions?: unknown[] }; Period: number; Stat: string } }[];
    const metrics = all.filter((m) => m.MetricStat);
    const workflowRef = { Name: "StateMachineArn", Value: { Ref: stack.getLogicalId(workflow.node.defaultChild as never) } };
    expect(metrics.map((m) => m.MetricStat!.Metric)).toEqual(
      expect.arrayContaining([
        { Namespace: METRICS_NAMESPACE, MetricName: "RunOutcomes", Dimensions: [{ Name: "Outcome", Value: "failed" }] },
        { Namespace: METRICS_NAMESPACE, MetricName: "RunsRetriedAfterOutcome" },
        { Namespace: "AWS/States", MetricName: "ExecutionsFailed", Dimensions: [workflowRef] },
        { Namespace: "AWS/States", MetricName: "ExecutionsTimedOut", Dimensions: [workflowRef] },
        { Namespace: "AWS/States", MetricName: "ExecutionsAborted", Dimensions: [workflowRef] },
        { Namespace: METRICS_NAMESPACE, MetricName: "FailedRunsRecovered" },
      ]),
    );
    expect(metrics).toHaveLength(6);
    for (const m of metrics) expect(m.MetricStat).toMatchObject({ Period: 300, Stat: "Sum" });
    // Every source adds, except the Runs runFailed finished again, which cancel the failed executions they caused.
    const idOf = (metricName: string) => metrics.find((m) => m.MetricStat!.Metric.MetricName === metricName)!.Id;
    const expression = all.find((m) => m.Expression)!.Expression!;
    const terms = expression.split(/ (?=[+-] )/);
    const subtracted = terms.filter((t) => t.startsWith("- ")).map((t) => t.match(/FILL\((\w+), 0\)/)![1]);
    expect(subtracted).toEqual([idOf("FailedRunsRecovered")]);
    expect(terms).toHaveLength(6);
  });

  it("counts a Run runFailed finished again as recovered, and one whose end failed again, whoever found it, as retried (ADR-0015)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const filter = (metricName: string) => ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties!.MetricTransformations).includes(`"${metricName}"`))![1].Properties;
    const logGroup = { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) };
    // Only runFailed's: each one leads the workflow to its Fail state, so it matches one failed execution. The sweep's has none.
    expect(filter("FailedRunsRecovered")).toEqual({
      LogGroupName: logGroup,
      FilterPattern: '{ ($.message.event = "run-failed-after-outcome") && ($.message.by = "runFailed") && ($.message.finished IS TRUE) }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "FailedRunsRecovered", MetricValue: "1", Unit: "Count" }],
    });
    expect(filter("RunsRetriedAfterOutcome")).toEqual({
      LogGroupName: logGroup,
      FilterPattern: '{ ($.message.event = "run-failed-after-outcome") && ($.message.finished IS FALSE) }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "RunsRetriedAfterOutcome", MetricValue: "1", Unit: "Count" }],
    });
  });

  it("counts the merge step's outcomes per repo, for base moves per merge, and alarms on none of them (#43)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties!.MetricTransformations).includes('"MergeOutcomes"'))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ ($.message.event = "run-outcome") && (($.message.outcome = "merged") || ($.message.outcome = "merge-queued") || ($.message.outcome = "base-moved")) }',
      MetricTransformations: [
        {
          MetricNamespace: METRICS_NAMESPACE,
          MetricName: "MergeOutcomes",
          MetricValue: "1",
          Dimensions: [
            { Key: "Repo", Value: "$.message.repo" },
            { Key: "Outcome", Value: "$.message.outcome" },
          ],
          Unit: "Count",
        },
      ],
    });
    for (const [, alarm] of ofType("AWS::CloudWatch::Alarm")) expect(JSON.stringify(alarm.Properties)).not.toContain("MergeOutcomes");
  });

  it("alarms when the last hour's GitHub writes stay at 90% of the hourly budget or more for 30 minutes (ADR-0011)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const filter = (metricName: string) => ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties!.MetricTransformations).includes(`"${metricName}"`))![1].Properties;
    const logGroup = { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) };
    expect(filter("GitHubWritesLastHour")).toEqual({
      LogGroupName: logGroup,
      FilterPattern: '{ $.message.event = "write-budget" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "GitHubWritesLastHour", MetricValue: "$.message.usedLastHour", Unit: "Count" }],
    });
    expect(filter("GitHubHourlyWriteBudget")).toEqual({
      LogGroupName: logGroup,
      FilterPattern: '{ $.message.event = "write-budget" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "GitHubHourlyWriteBudget", MetricValue: "$.message.hourlyBudget", Unit: "Count" }],
    });
    const alarm = alarmBy(ofType, "WriteBudget");
    // A burst that touches the budget doesn't alarm; half an hour at it does. Admission off logs nothing, which is no breach.
    expect(alarm).toMatchObject({
      Threshold: WRITE_BUDGET_ALARM_PERCENT,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: WRITE_BUDGET_ALARM_PERIODS,
      DatapointsToAlarm: WRITE_BUDGET_ALARM_PERIODS,
      TreatMissingData: "notBreaching",
    });
    expect(WRITE_BUDGET_ALARM_PERCENT).toBe(90);
    expect(WRITE_BUDGET_ALARM_PERIODS).toBe(6);
    const metrics = alarm.Metrics as { Id: string; Expression?: string; MetricStat?: { Metric: { MetricName: string }; Period: number; Stat: string } }[];
    const stats = metrics.filter((m) => m.MetricStat);
    expect(stats.map((m) => [m.MetricStat!.Metric.MetricName, m.MetricStat!.Stat, m.MetricStat!.Period]).sort()).toEqual([
      ["GitHubHourlyWriteBudget", "Maximum", 300],
      ["GitHubWritesLastHour", "Minimum", 300],
    ]);
    const used = stats.find((m) => m.MetricStat!.Metric.MetricName === "GitHubWritesLastHour")!.Id;
    const budget = stats.find((m) => m.MetricStat!.Metric.MetricName === "GitHubHourlyWriteBudget")!.Id;
    expect(metrics.find((m) => m.Expression)!.Expression).toBe(`IF(FILL(${budget}, 0) > 0, 100 * FILL(${used}, 0) / ${budget}, 0)`);
    expect(alarm.AlarmActions).toHaveLength(1);
    expect(alarm.OKActions).toEqual(alarm.AlarmActions);
  });

  it("alarms on a stuck Run: one the sweep reclaimed after it missed its heartbeats", () => {
    const { ofType } = synth(false);
    expect(alarmBy(ofType, "StuckRun")).toMatchObject({
      Namespace: METRICS_NAMESPACE,
      MetricName: "RunOutcomes",
      Dimensions: [{ Name: "Outcome", Value: "heartbeat-lost" }],
      Statistic: "Sum",
      Period: 300,
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
    });
  });

  it("alarms when no poll has finished for 10 minutes, counting a missing metric as stalled (ADR-0007)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("PollsFinished"))!;
    expect(filter.Properties).toMatchObject({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ $.message.event = "poll-finished" }',
    });
    const alarm = alarmBy(ofType, "StalledIntake");
    expect(alarm).toMatchObject({
      Namespace: METRICS_NAMESPACE,
      MetricName: "PollsFinished",
      Statistic: "Sum",
      Period: 300,
      EvaluationPeriods: 2,
      Threshold: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "breaching",
    });
    expect(alarm.AlarmActions).toHaveLength(1);
    expect(alarm.OKActions).toEqual(alarm.AlarmActions);
  });

  it("alarms on any stranded Ticket a sweep reports, from the core's log group (#38)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("StrandedTickets"))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ $.message.event = "stranded-ticket" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "StrandedTickets", MetricValue: "1", Unit: "Count" }],
    });
    const alarm = alarmBy(ofType, "StrandedTicket");
    expect(alarm).toMatchObject({
      Namespace: METRICS_NAMESPACE,
      MetricName: "StrandedTickets",
      Statistic: "Sum",
      Period: 300,
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 1,
      TreatMissingData: "notBreaching",
    });
    expect(alarm.AlarmActions).toHaveLength(1);
    expect(alarm.OKActions).toEqual(alarm.AlarmActions);
  });

  it("alarms when every finished poll for 30 minutes stopped behind, which the stalled-intake alarm can't see (#37)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("PollsBehind"))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ ($.message.event = "poll-finished") && ($.message.caughtUp IS FALSE) }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "PollsBehind", MetricValue: "1", Unit: "Count" }],
    });
    const alarm = alarmBy(ofType, "IntakeBehind");
    // One poll that caught up in a period clears it; no polls at all is the stalled-intake alarm's job.
    expect(alarm).toMatchObject({
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: INTAKE_BEHIND_PERIODS,
      DatapointsToAlarm: INTAKE_BEHIND_PERIODS,
      TreatMissingData: "notBreaching",
    });
    expect(INTAKE_BEHIND_PERIODS).toBe(6);
    const metrics = alarm.Metrics as { Expression?: string; MetricStat?: { Metric: { Namespace: string; MetricName: string }; Period: number; Stat: string } }[];
    expect(metrics.filter((m) => m.MetricStat).map((m) => [m.MetricStat!.Metric.MetricName, m.MetricStat!.Stat, m.MetricStat!.Period]).sort()).toEqual([
      ["PollsBehind", "Sum", 300],
      ["PollsFinished", "Sum", 300],
    ]);
    expect(metrics.find((m) => m.Expression)!.Expression).toMatch(/^IF\(FILL\(\w+, 0\) > 0, FILL\(\w+, 0\) \/ \w+, 0\)$/);
    expect(alarm.OKActions).toEqual(alarm.AlarmActions);
  });

  it("alarms when a queued implement or explore Run has waited over an hour, from the oldest wait each sweep logs (ADR-0009)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("OldestQueuedRunMinutes"))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ $.message.event = "queue-age" }',
      MetricTransformations: [
        { MetricNamespace: METRICS_NAMESPACE, MetricName: "OldestQueuedRunMinutes", MetricValue: "$.message.oldestWaitMinutes", Dimensions: [{ Key: "Task", Value: "$.message.task" }], Unit: "None" },
      ],
    });
    const alarm = alarmBy(ofType, "StarvedQueue");
    // Nothing queued logs nothing, which is no starvation.
    expect(alarm).toMatchObject({ Threshold: STARVED_QUEUE_MINUTES, ComparisonOperator: "GreaterThanThreshold", EvaluationPeriods: 1, TreatMissingData: "notBreaching" });
    expect(STARVED_QUEUE_MINUTES).toBe(60);
    const metrics = alarm.Metrics as { Expression?: string; MetricStat?: { Metric: { Namespace: string; MetricName: string; Dimensions: unknown[] }; Period: number; Stat: string } }[];
    expect(metrics.filter((m) => m.MetricStat).map((m) => m.MetricStat!)).toEqual(
      ["implement", "explore"].map((task) => ({
        Metric: { Namespace: METRICS_NAMESPACE, MetricName: "OldestQueuedRunMinutes", Dimensions: [{ Name: "Task", Value: task }] },
        Period: 300,
        Stat: "Maximum",
      })),
    );
    expect(metrics.find((m) => m.Expression)!.Expression).toMatch(/^MAX\(\[FILL\(\w+, 0\), FILL\(\w+, 0\)\]\)$/);
    expect(alarm.AlarmActions).toHaveLength(1);
    expect(alarm.OKActions).toEqual(alarm.AlarmActions);
  });

  it("alarms when the paced writer has deferred GitHub writes in every 5 minutes for 15 (ADR-0011)", () => {
    const { ofType, stack, coreLogs } = synth(false);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("DeferredGitHubWrites"))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(coreLogs.node.defaultChild as never) },
      FilterPattern: '{ $.message.event = "write-deferred" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "DeferredGitHubWrites", MetricValue: "1", Unit: "Count" }],
    });
    const alarm = alarmBy(ofType, "DeferredWrites");
    // A burst's short deferrals don't alarm; only deferrals in three periods running do. No deferral logs nothing.
    expect(alarm).toMatchObject({
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: DEFERRED_WRITES_PERIODS,
      DatapointsToAlarm: DEFERRED_WRITES_PERIODS,
      TreatMissingData: "notBreaching",
      Namespace: METRICS_NAMESPACE,
      MetricName: "DeferredGitHubWrites",
      Statistic: "Sum",
      Period: 300,
    });
    expect(DEFERRED_WRITES_PERIODS).toBe(3);
    expect(alarm.AlarmActions).toHaveLength(1);
    expect(alarm.OKActions).toEqual(alarm.AlarmActions);
  });

  it("alarms on a blocked egress attempt from the DNS Firewall's query logs", () => {
    const { ofType, stack, dnsFirewallQueryLogs } = synth(true);
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("BlockedEgress"))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(dnsFirewallQueryLogs!.node.defaultChild as never) },
      FilterPattern: '{ $.firewall_rule_action = "BLOCK" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "BlockedEgressQueries", MetricValue: "1", DefaultValue: 0, Unit: "Count" }],
    });
    expectBlockedEgressAlarm(alarmBy(ofType, "BlockedEgress"));
  });

  it("alarms on every connection Network Firewall blocks, direct-IP ones included, through the same blocked-egress alarm", () => {
    let alerts!: logs.LogGroup;
    const { ofType, stack } = build(true, (stack, ops) => {
      alerts = new logs.LogGroup(stack, "FirewallAlertLogs");
      ops.watchNetworkFirewallAlertLogs(alerts);
      expect(() => ops.watchNetworkFirewallAlertLogs(alerts)).toThrow(/already/);
    });
    const [, filter] = ofType("AWS::Logs::MetricFilter").find(([, f]) => JSON.stringify(f.Properties).includes("BlockedEgressConnections"))!;
    expect(filter.Properties).toEqual({
      LogGroupName: { Ref: stack.getLogicalId(alerts.node.defaultChild as never) },
      FilterPattern: '{ $.event.alert.action = "blocked" }',
      MetricTransformations: [{ MetricNamespace: METRICS_NAMESPACE, MetricName: "BlockedEgressConnections", MetricValue: "1", DefaultValue: 0, Unit: "Count" }],
    });
    const alarms = ofType("AWS::CloudWatch::Alarm").filter(([id]) => id.includes("BlockedEgress"));
    expect(alarms).toHaveLength(1);
    expectBlockedEgressAlarm(alarms[0]![1].Properties!);
  });

  it("alarms on blocked connections even with no DNS Firewall connected", () => {
    const { ofType } = build(false, (stack, ops) => {
      ops.watchNetworkFirewallAlertLogs(new logs.LogGroup(stack, "FirewallAlertLogs"));
      expect(ops.blockedEgressAlarm).toBeDefined();
      ops.watchDnsFirewallQueryLogs(new logs.LogGroup(stack, "LateQueryLogs"));
    });
    expect(ofType("AWS::CloudWatch::Alarm").filter(([id]) => id.includes("BlockedEgress"))).toHaveLength(1);
  });

  it("has no blocked-egress filter or alarm until a DNS Firewall query-log group is connected", () => {
    const { ofType, ops } = synth(false);
    expect(ofType("AWS::CloudWatch::Alarm")).toHaveLength(8);
    expect(ofType("AWS::Logs::MetricFilter")).toHaveLength(11);
    expect(ops.blockedEgressAlarm).toBeUndefined();
  });

  it("connects a DNS Firewall query-log group once", () => {
    const { ops, stack } = build(false); // its own stack: this test adds to it
    const group = new logs.LogGroup(stack, "LateQueryLogs");
    ops.watchDnsFirewallQueryLogs(group);
    expect(ops.blockedEgressAlarm).toBeDefined();
    expect(() => ops.watchDnsFirewallQueryLogs(group)).toThrow(/already/);
  });

  it("provides the Runner's stdout and stderr log group, with the factory's retention, for the Runner to write to", () => {
    const { json, ops, stack } = synth(false);
    const runnerLogsId = (stack.resolve(ops.runnerLogs.logGroupName) as { Ref: string }).Ref;
    expect(runnerLogsId).toMatch(/RunnerLogs/);
    expect(json.Resources[runnerLogsId]).toMatchObject({ Type: "AWS::Logs::LogGroup", Properties: { RetentionInDays: 30 } });
    // Nothing reads the Runner's own output for an alarm.
    for (const r of Object.values(json.Resources).filter((r) => r.Type === "AWS::Logs::MetricFilter")) expect(JSON.stringify(r.Properties)).not.toContain(runnerLogsId);
  });
});
