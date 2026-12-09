// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A Bedrock spend alarm per inference profile (#13), from the synthesized factory stack: sourced from Bedrock's own
// metrics, never from anything a Runner writes, and delivered to #14's alarm topic.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { MODEL_PRICES_USD_PER_MTOK } from "../../infra/bedrock-spend-alarms.js";
import { FactoryStack } from "../../infra/factory-stack.js";

type Resource = { Type: string; Properties?: Record<string, any> };
type Query = { Id: string; Expression?: string; MetricStat?: { Metric: { Namespace: string; MetricName: string; Dimensions: { Name: string; Value: unknown }[] }; Stat: string; Period: number } };
let resources: Record<string, Resource>;
let parameters: Record<string, { Type: string; Default?: unknown }>;
const json = (v: unknown) => JSON.stringify(v);
const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const spendAlarms = () => ofType("AWS::CloudWatch::Alarm").filter(([id]) => id.includes("BedrockSpend"));

beforeAll(() => {
  const t = Template.fromStack(new FactoryStack(new App(), "SoftwareFactory", { env: { account: "111111111111", region: "us-west-2" } })).toJSON() as { Resources: Record<string, Resource>; Parameters: typeof parameters };
  resources = t.Resources;
  parameters = t.Parameters;
});

describe("Bedrock spend alarms", () => {
  it("watch every inference profile, one alarm each, on #14's alarm topic", () => {
    const profiles = ofType("AWS::Bedrock::ApplicationInferenceProfile").map(([id]) => id);
    expect(spendAlarms()).toHaveLength(profiles.length);
    for (const id of profiles) {
      const watching = spendAlarms().filter(([, a]) => json(a.Properties!.Metrics).includes(`"${id}"`));
      expect(watching, id).toHaveLength(1);
      expect(json(watching[0]![1].Properties!.AlarmActions)).toContain("OperationsAlarmTopic");
    }
  });

  it("are sourced outside the Runner: Bedrock's own token metrics for that profile, by its ARN or ID", () => {
    for (const [, alarm] of spendAlarms()) {
      const stats = (alarm.Properties!.Metrics as Query[]).filter((m) => m.MetricStat).map((m) => m.MetricStat!);
      expect(stats.length).toBeGreaterThan(0);
      expect(new Set(stats.map((s) => s.Metric.Namespace))).toEqual(new Set(["AWS/Bedrock"]));
      expect(new Set(stats.map((s) => s.Metric.MetricName))).toEqual(new Set(["InputTokenCount", "OutputTokenCount", "CacheWriteInputTokenCount", "CacheReadInputTokenCount"]));
      const values = json(stats.map((s) => s.Metric.Dimensions));
      expect(values).toContain("InferenceProfileArn");
      expect(values).toContain("InferenceProfileId");
      for (const s of stats) expect(s.Metric.Dimensions.map((d) => d.Name)).toEqual(["ModelId"]);
      expect(stats.every((s) => s.Stat === "Sum" && s.Period === 3600)).toBe(true);
    }
  });

  it("weigh tokens by the profile's model's prices into estimated dollars, against a deploy-time hourly threshold", () => {
    expect(parameters.BedrockSpendAlarmUsdPerHour).toMatchObject({ Type: "Number", Default: 20 });
    const opus = spendAlarms().find(([id]) => id.includes("implement"))!;
    const expression = (opus[1].Properties!.Metrics as Query[]).find((m) => m.Expression)!.Expression!;
    const p = MODEL_PRICES_USD_PER_MTOK["claude-opus-5-5"];
    for (const price of [p.input, p.output, p.cacheWrite, p.cacheRead]) expect(expression).toContain(`* ${price}`);
    expect(expression).toMatch(/\/ 1000000$/);
    expect(opus[1].Properties).toMatchObject({ Threshold: { Ref: "BedrockSpendAlarmUsdPerHour" }, ComparisonOperator: "GreaterThanOrEqualToThreshold", TreatMissingData: "notBreaching" });
    // CloudWatch allows at most 10 metrics in an alarm.
    for (const [, alarm] of spendAlarms()) expect((alarm.Properties!.Metrics as Query[]).filter((m) => m.MetricStat).length).toBeLessThanOrEqual(10);
  });

  it("can't be fed by a Runner: no Runner role may put metrics", () => {
    for (const [id, policy] of ofType("AWS::IAM::Policy")) {
      if (!json(policy.Properties!.Roles).match(/Runner(Explore|Implement|Review|Rework|Verify)ExecutionRole/)) continue;
      expect(json(policy.Properties!.PolicyDocument), id).not.toMatch(/cloudwatch:/);
    }
  });
});
