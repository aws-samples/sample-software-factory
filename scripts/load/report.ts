// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Writes a load run's report (#19) from what the factory recorded. It reads only: the run's Tickets and PRs from
// GitHub, the core Lambda's `run-outcome`, `run-failed-after-outcome`, `github-call` and `write-budget` entries through CloudWatch Logs Insights, and a few
// CloudWatch metric sums (Bedrock throttles and tokens, Run workflow failures). It never calls the factory itself.
//
//   npx tsx scripts/load/report.ts --repo owner/load-test[,owner/load-test-2,...] --run-id a1 --profile <profile> --region <region>
//       [--stack SoftwareFactory] [--cap 10] [--description "phase A: stub agent, cap 10"] [--until <ISO time>]
//       [--out docs/research/load-test-a1.md]
//
// Run it before teardown, which deletes the label it finds the Tickets by.
import { writeFile } from "node:fs/promises";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { CloudWatchClient, GetMetricDataCommand, ListMetricsCommand, type Dimension } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand } from "@aws-sdk/client-cloudwatch-logs";
import { GITHUB_CALL_EVENT, type GitHubCall } from "../../src/adapters/github-app/github-calls.js";
import { RUN_OUTCOME_EVENT, type RunOutcomeLogEntry } from "../../src/adapters/run-outcome-log.js";
import { RUN_FAILED_AFTER_OUTCOME_EVENT, WRITE_BUDGET_EVENT, type FailedAfterOutcome } from "../../src/core/factory-core.js";
import { args, checkRepos, gitHub, loadLabel, required } from "./github.js";
import { loadReport, type CallEntry, type MetricSum, type TicketFacts, type WriteBudgetSample } from "./report-lib.js";

/** Logs Insights returns at most this many rows per query; a window that hits it is split in two. */
const INSIGHTS_LIMIT = 10_000;

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const repos = checkRepos(required(opts, "repo"));
  const runId = required(opts, "run-id");
  const label = loadLabel(runId);
  const aws = { region: required(opts, "region"), profile: required(opts, "profile") };
  const stack = opts.get("stack") ?? "SoftwareFactory";
  const cap = opts.has("cap") ? Number(opts.get("cap")) : undefined;
  const out = opts.get("out") ?? `docs/research/load-test-${runId}.md`;

  const tickets: TicketFacts[] = [];
  for (const repo of repos) tickets.push(...(await ticketFacts(repo, label)));
  if (tickets.length === 0) throw new Error(`no Tickets labelled ${label} in ${repos.join(", ")}`);
  const from = new Date(Math.min(...tickets.map((t) => t.createdAt.getTime())) - 2 * 60_000);
  const to = opts.has("until") ? new Date(required(opts, "until")) : new Date();
  console.error(`${tickets.length} Tickets; window ${from.toISOString()} to ${to.toISOString()}`);

  const outputs = await stackOutputs(new CloudFormationClient(aws), stack);
  const logs = new CloudWatchLogsClient(aws);
  const logGroup = outputs.CoreLogGroupName;
  if (!logGroup) throw new Error(`stack ${stack} has no CoreLogGroupName output: deploy the factory first`);

  const outcomes = (await insights(logs, logGroup, RUN_OUTCOME_EVENT, from, to)).map((e) => e.message as RunOutcomeLogEntry);
  const failedAfterOutcome = (await insights(logs, logGroup, RUN_FAILED_AFTER_OUTCOME_EVENT, from, to)).map((e) => e.message as FailedAfterOutcome);
  const calls: CallEntry[] = (await insights(logs, logGroup, GITHUB_CALL_EVENT, from, to)).map((e) => ({ ...(e.message as GitHubCall), at: e.at }));
  const writeBudget: WriteBudgetSample[] = (await insights(logs, logGroup, WRITE_BUDGET_EVENT, from, to)).map((e) => ({ at: e.at, usedLastHour: (e.message as { usedLastHour: number }).usedLastHour }));
  const metrics = await metricSums(new CloudWatchClient(aws), outputs.RunWorkflowArn, from, to);

  const report = loadReport({ runId, repos, ...(opts.has("description") ? { description: opts.get("description")! } : {}), ...(cap === undefined ? {} : { cap }), window: { from, to }, tickets, outcomes, failedAfterOutcome, calls, metrics, writeBudget });
  await writeFile(out, `${report}\n`);
  console.error(`Wrote ${out} (${outcomes.length} Run outcomes, ${calls.length} GitHub requests).`);
}

/** The run's Tickets, and when each one's factory PR was merged, if it was. */
async function ticketFacts(repo: string, label: string): Promise<TicketFacts[]> {
  const github = gitHub();
  const issues = (await github.pages<{ number: number; created_at: string; pull_request?: unknown }>(`/repos/${repo}/issues?state=all&labels=${encodeURIComponent(label)}`)).filter((i) => !i.pull_request);
  const [owner] = repo.split("/");
  const facts: TicketFacts[] = [];
  for (const i of issues) {
    const prs = await github.pages<{ merged_at: string | null }>(`/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:agent/${i.number}`)}`);
    const mergedAt = prs.map((p) => p.merged_at).find((m): m is string => m !== null);
    facts.push({ repo, number: i.number, createdAt: new Date(i.created_at), ...(mergedAt ? { mergedAt: new Date(mergedAt) } : {}) });
  }
  return facts.sort((a, b) => a.number - b.number);
}

async function stackOutputs(cfn: CloudFormationClient, stack: string): Promise<Record<string, string>> {
  const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stack }));
  return Object.fromEntries((Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey ?? "", o.OutputValue ?? ""]));
}

/** Every core log entry whose message is `event` in the window, splitting the window if a query hits the row limit. */
async function insights(logs: CloudWatchLogsClient, logGroup: string, event: string, from: Date, to: Date): Promise<{ at: Date; message: unknown }[]> {
  const { queryId } = await logs.send(
    new StartQueryCommand({
      logGroupName: logGroup,
      startTime: Math.floor(from.getTime() / 1000),
      endTime: Math.ceil(to.getTime() / 1000),
      queryString: `fields @timestamp, @message | filter message.event = "${event}" | sort @timestamp asc | limit ${INSIGHTS_LIMIT}`,
    }),
  );
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = await logs.send(new GetQueryResultsCommand({ queryId }));
    if (res.status === "Running" || res.status === "Scheduled") continue;
    if (res.status !== "Complete") throw new Error(`Logs Insights query ${res.status}`);
    const rows = res.results ?? [];
    if (rows.length >= INSIGHTS_LIMIT && to.getTime() - from.getTime() > 60_000) {
      const mid = new Date((from.getTime() + to.getTime()) / 2);
      return [...(await insights(logs, logGroup, event, from, mid)), ...(await insights(logs, logGroup, event, new Date(mid.getTime() + 1), to))];
    }
    return rows.map((row) => {
      const field = (name: string) => row.find((f) => f.field === name)?.value ?? "";
      const record = JSON.parse(field("@message")) as { message: unknown };
      return { at: new Date(`${field("@timestamp").replace(" ", "T")}Z`), message: record.message };
    });
  }
}

/** Sums of the metrics that show the scarce resources pushing back: Bedrock throttles and tokens, and workflow failures. */
async function metricSums(cw: CloudWatchClient, workflowArn: string | undefined, from: Date, to: Date): Promise<MetricSum[]> {
  const queries: { label: string; namespace: string; name: string; dimensions: Dimension[] }[] = [];
  if (workflowArn) {
    for (const name of ["ExecutionsFailed", "ExecutionsTimedOut", "ExecutionThrottled", "ExecutionsStarted"]) {
      queries.push({ label: `Run workflow ${name}`, namespace: "AWS/States", name, dimensions: [{ Name: "StateMachineArn", Value: workflowArn }] });
    }
  }
  for (const name of ["Invocations", "InvocationThrottles", "InputTokenCount", "OutputTokenCount"]) {
    const { Metrics } = await cw.send(new ListMetricsCommand({ Namespace: "AWS/Bedrock", MetricName: name }));
    for (const m of Metrics ?? []) {
      const model = m.Dimensions?.find((d) => d.Name === "ModelId")?.Value;
      if (!model || (m.Dimensions?.length ?? 0) !== 1) continue; // one series per model, not its breakdowns
      queries.push({ label: `Bedrock ${name} (${model})`, namespace: "AWS/Bedrock", name, dimensions: m.Dimensions! });
    }
  }
  if (queries.length === 0) return [];

  const period = Math.max(60, Math.ceil((to.getTime() - from.getTime()) / 60_000) * 60);
  const sums: MetricSum[] = [];
  for (let i = 0; i < queries.length; i += 400) {
    const batch = queries.slice(i, i + 400);
    const res = await cw.send(
      new GetMetricDataCommand({
        StartTime: from,
        EndTime: to,
        MetricDataQueries: batch.map((q, j) => ({ Id: `m${j}`, Label: q.label, MetricStat: { Metric: { Namespace: q.namespace, MetricName: q.name, Dimensions: q.dimensions }, Period: period, Stat: "Sum" } })),
      }),
    );
    for (const [j, q] of batch.entries()) {
      const values = res.MetricDataResults?.find((r) => r.Id === `m${j}`)?.Values ?? [];
      const total = values.reduce((a, b) => a + b, 0);
      if (total > 0 || q.namespace === "AWS/States") sums.push({ label: q.label, sum: total });
    }
  }
  return sums;
}

await main();
