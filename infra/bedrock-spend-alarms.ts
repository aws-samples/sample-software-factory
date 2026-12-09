// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// A Bedrock spend alarm per application inference profile (#13; #3 review, finding 7: stolen execution-role
// credentials show up as cost). Sourced outside the Runner: Bedrock's own AWS/Bedrock token metrics, which no Runner
// role can write (they may put no metrics at all), weighted by each model's per-token price into estimated dollars.
import { CfnParameter, Duration, Stack } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import type * as sns from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";
import type { ModelId } from "../src/core/target-repos.js";
import type { AgentInferenceProfile } from "./inference-profiles.js";

/**
 * USD per million tokens, used only to weigh token counts into an estimate. These are Anthropic's first-party list
 * prices (cache writes at 1.25x input, the 5-minute TTL); Bedrock's prices for the cross-region profiles may differ.
 * The alarm is a tripwire for runaway or stolen spend, not billing: check them against Bedrock pricing.
 */
export const MODEL_PRICES_USD_PER_MTOK: Readonly<Record<ModelId, { input: number; output: number; cacheWrite: number; cacheRead: number }>> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
};

/** How often spend is summed: an hour's spend over the threshold alarms. */
export const SPEND_ALARM_PERIOD = Duration.hours(1);

const TOKEN_METRICS = { input: "InputTokenCount", output: "OutputTokenCount", cacheWrite: "CacheWriteInputTokenCount", cacheRead: "CacheReadInputTokenCount" } as const;

export interface BedrockSpendAlarmsProps {
  readonly profiles: readonly AgentInferenceProfile[];
  /** #14's alarm topic. */
  readonly topic: sns.ITopic;
}

export class BedrockSpendAlarms extends Construct {
  readonly alarms: readonly cloudwatch.Alarm[];
  readonly threshold: CfnParameter;

  constructor(scope: Construct, id: string, props: BedrockSpendAlarmsProps) {
    super(scope, id);
    this.threshold = new CfnParameter(Stack.of(this), "BedrockSpendAlarmUsdPerHour", {
      type: "Number",
      default: 20,
      minValue: 0,
      description: "Alarm when one inference profile's estimated Bedrock spend in an hour reaches this many US dollars.",
    });
    const action = new cwActions.SnsAction(props.topic);
    this.alarms = props.profiles.map(({ task, model, profile }) => {
      // Bedrock reports an application profile's usage under the ModelId the caller named. Which form that takes for an
      // application inference profile (its ARN or its ID) isn't documented, so both are summed: one of them stays empty.
      const usingMetrics: Record<string, cloudwatch.IMetric> = {};
      const terms: string[] = [];
      const prices = MODEL_PRICES_USD_PER_MTOK[model];
      for (const [key, metricName] of Object.entries(TOKEN_METRICS) as [keyof typeof TOKEN_METRICS, string][]) {
        const ids = (["arn", "id"] as const).map((form) => {
          const mid = `${key.toLowerCase()}${form === "arn" ? "Arn" : "Id"}`;
          usingMetrics[mid] = new cloudwatch.Metric({
            namespace: "AWS/Bedrock",
            metricName,
            dimensionsMap: { ModelId: form === "arn" ? profile.attrInferenceProfileArn : profile.attrInferenceProfileId },
            statistic: "Sum",
            period: SPEND_ALARM_PERIOD,
          });
          return `FILL(${mid}, 0)`;
        });
        terms.push(`(${ids.join(" + ")}) * ${prices[key]}`);
      }
      const alarm = new cloudwatch.Alarm(this, `${task}-${model}`, {
        alarmDescription: `Estimated Bedrock spend on the ${task} Tasks' ${model} inference profile reached the hourly threshold. If no Runs explain it, the profile's execution role may be in use elsewhere.`,
        metric: new cloudwatch.MathExpression({ label: `Estimated USD: ${task} on ${model}`, expression: `(${terms.join(" + ")}) / 1000000`, usingMetrics, period: SPEND_ALARM_PERIOD }),
        threshold: this.threshold.valueAsNumber,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(action);
      return alarm;
    });
  }
}
