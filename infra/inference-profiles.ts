// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The agent Tasks' Bedrock application inference profiles (#13): one per Task for each model the Target repo registry
// may run that Task on. A Task's execution role may invoke only its own profiles, so its spend shows per Task (and per
// model), and a stolen role can't spend on another Task's profile.
import { CfnParameter, Fn, Stack } from "aws-cdk-lib";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import type { Construct } from "constructs";
import { DEFAULT_MODELS, type AgentTask, type ModelId, type TargetRepoRegistry } from "../src/core/target-repos.js";

export interface AgentInferenceProfile {
  readonly task: AgentTask;
  readonly model: ModelId;
  readonly profile: bedrock.CfnApplicationInferenceProfile;
}

/** Which system (cross-region) inference profile each model's application profiles copy, as a stack parameter. */
const SOURCES: Readonly<Record<ModelId, { readonly parameter: string; readonly defaultId: string }>> = {
  "claude-opus-5-5": { parameter: "OpusInferenceProfileSource", defaultId: "us.anthropic.claude-opus-5-5" },
  "claude-sonnet-5-5": { parameter: "SonnetInferenceProfileSource", defaultId: "us.anthropic.claude-sonnet-5-5" },
};

/** Every (Task, model) pair the registry can start a Run on: each Task's default model, plus any repo's override. */
export function agentModelPairs(registry: TargetRepoRegistry): { task: AgentTask; model: ModelId }[] {
  const pairs: { task: AgentTask; model: ModelId }[] = [];
  for (const task of Object.keys(DEFAULT_MODELS) as AgentTask[]) {
    const models = new Set<ModelId>([DEFAULT_MODELS[task], ...registry.repos.map((r) => registry.lookup(r).models[task])]);
    for (const model of models) pairs.push({ task, model });
  }
  return pairs;
}

/**
 * Creates the profiles in `scope`. A Task's profile for its default model keeps the name and logical ID it had before
 * models could vary per repo (`software-factory-<task>`), so deployed profiles aren't replaced; other models' profiles
 * are named `software-factory-<task>-<model>`. Name, description and model source all replace a profile when changed,
 * so none of them is derived from anything that changes between deploys except the source parameter.
 */
export function createAgentInferenceProfiles(scope: Construct, registry: TargetRepoRegistry): AgentInferenceProfile[] {
  const stack = Stack.of(scope);
  const sourceArns = new Map<ModelId, string>();
  const source = (model: ModelId) => {
    let arn = sourceArns.get(model);
    if (!arn) {
      const { parameter, defaultId } = SOURCES[model];
      const param = (stack.node.tryFindChild(parameter) as CfnParameter | undefined) ??
        new CfnParameter(stack, parameter, {
          type: "String",
          default: defaultId,
          allowedPattern: "^[a-z0-9.:-]+$",
          description: `The system inference profile ID the ${model} application inference profiles copy.`,
        });
      arn = Fn.sub("arn:${AWS::Partition}:bedrock:${AWS::Region}:${AWS::AccountId}:inference-profile/${Id}", { Id: param.valueAsString });
      sourceArns.set(model, arn);
    }
    return arn;
  };
  return agentModelPairs(registry).map(({ task, model }) => {
    const isDefault = DEFAULT_MODELS[task] === model;
    const id = isDefault ? `${cap(task)}InferenceProfile` : `${cap(task)}${pascal(model)}InferenceProfile`;
    const profile = new bedrock.CfnApplicationInferenceProfile(scope, id, {
      inferenceProfileName: isDefault ? `software-factory-${task}` : `software-factory-${task}-${model}`,
      modelSource: { copyFrom: source(model) },
      tags: [
        { key: "software-factory:task", value: task },
        { key: "software-factory:model", value: model },
      ],
    });
    return { task, model, profile };
  });
}

function cap(s: string): string {
  return s[0]!.toUpperCase() + s.slice(1);
}

function pascal(s: string): string {
  return s.split(/[^A-Za-z0-9]+/).filter(Boolean).map(cap).join("");
}
