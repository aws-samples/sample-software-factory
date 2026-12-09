// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { CfnCondition, CfnParameter, Duration, Fn, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import type * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { Construct } from "constructs";
import { RUN_OUTCOME_EVENT } from "../src/adapters/run-outcome-log.js";
import { WRITE_DEFERRED_EVENT } from "../src/adapters/github-app/paced-github.js";
import { POLL_EVENT, QUEUE_AGE_EVENT, RUN_FAILED_AFTER_OUTCOME_EVENT, STRANDED_TICKET_EVENT, WRITE_BUDGET_EVENT } from "../src/core/factory-core.js";

/** Where the factory's own metrics live. Only metric filters on factory-owned log groups put data here. */
export const METRICS_NAMESPACE = "SoftwareFactory";

/** How long the factory keeps its operational logs: as long as it keeps a Run's artifacts (30 days). */
export const OPERATIONAL_LOG_RETENTION = logs.RetentionDays.ONE_MONTH;

const BLOCKED_QUERIES = "BlockedEgressQueries";
const BLOCKED_CONNECTIONS = "BlockedEgressConnections";

/** Alarms evaluate over one sweep interval, so a stuck Run alarms within one sweep of being reclaimed. */
const ALARM_PERIOD = Duration.minutes(5);

/** Polls run every minute; this many alarm periods with no finished poll means intake has stalled (ADR-0007). */
const STALLED_INTAKE_PERIODS = 2;

const POLLS_BEHIND = "PollsBehind";

const STRANDED_TICKETS = "StrandedTickets";

/** Alarm periods in a row in which every finished poll was behind before the intake-behind alarm fires: 30 minutes (#37). */
export const INTAKE_BEHIND_PERIODS = 6;

const OLDEST_QUEUED = "OldestQueuedRunMinutes";

/**
 * A queued implement or explore Run waiting longer than this alarms (ADR-0009). In the scheduling simulation, every
 * steady arrival rate the factory keeps up with kept the longest implement wait under 45 minutes; only bursts of 50 or
 * more Tickets on one repo, or arrivals beyond capacity, went past an hour.
 */
export const STARVED_QUEUE_MINUTES = 60;

const DEFERRED_WRITES = "DeferredGitHubWrites";

/** Alarm periods in a row with a deferred GitHub write before the deferred-writes alarm fires: 15 minutes (ADR-0011). */
export const DEFERRED_WRITES_PERIODS = 3;

/** runFailed finished a Run again, after its workflow failed with the outcome recorded: the Run recovered (ADR-0015). */
const RECOVERED_FAILED_RUNS = "FailedRunsRecovered";

/** runFailed or the sweep couldn't finish a Run again, after its outcome was recorded, and retried it (ADR-0015). */
const RETRIED_AFTER_OUTCOME = "RunsRetriedAfterOutcome";

/** The merge step's outcomes, per repo: `merged`, or `merge-queued` and `base-moved` when it couldn't merge at once. */
const MERGE_OUTCOMES = "MergeOutcomes";

const WRITES_LAST_HOUR = "GitHubWritesLastHour";
const HOURLY_WRITE_BUDGET = "GitHubHourlyWriteBudget";

/** The share of the hourly write budget, in percent, the last hour's writes stay at or over before the write-budget alarm fires. */
export const WRITE_BUDGET_ALARM_PERCENT = 90;

/** Alarm periods in a row at WRITE_BUDGET_ALARM_PERCENT or more before the write-budget alarm fires: 30 minutes. */
export const WRITE_BUDGET_ALARM_PERIODS = 6;

export interface OperationalAlarmsProps {
  /** The Run workflow. Its failed, timed-out and aborted executions are failed Runs. */
  readonly workflow: sfn.IStateMachine;
  /**
   * The core Lambda's log group, with the JSON log format, where the core logs each Run's recorded outcome
   * (`logRunOutcomes`). Failed and stuck Runs are counted from here, and only here.
   */
  readonly coreLogs: logs.ILogGroup;
  /** The Runner egress VPC's Route 53 Resolver query-log group, where DNS Firewall logs what it blocks. Optional until #12. */
  readonly dnsFirewallQueryLogs?: logs.ILogGroup;
}

/**
 * Tells the operator about problems without a dashboard (#14): SNS alarms for failed Runs, stuck Runs, stranded Tickets, stalled or lagging intake,
 * a starved queue, deferred GitHub writes, a write budget running full, and blocked egress, and the log group for the Runner's stdout and stderr.
 * It also makes one metric no alarm reads, for graphing: the merge step's outcomes per repo, for the merge race (#43).
 *
 * Every alarm's source is outside the Runner: Step Functions' own execution metrics, the core Lambda's log of the
 * outcomes it recorded in the Ledger and of what its polls, sweeps and runFailed saw, and DNS Firewall's query logs. A Runner can write only to its own log group,
 * which no alarm reads, and no Runner role can put metrics or publish to the topic.
 */
export class OperationalAlarms extends Construct {
  /** Where every alarm goes. An operator subscribes with the AlarmEmail parameter, or out of band. */
  readonly topic: sns.Topic;
  /** For the Runner's stdout and stderr, so a Run can be debugged. Kept for OPERATIONAL_LOG_RETENTION; never alarmed on. */
  readonly runnerLogs: logs.LogGroup;
  readonly failedRunAlarm: cloudwatch.Alarm;
  readonly stuckRunAlarm: cloudwatch.Alarm;
  readonly stalledIntakeAlarm: cloudwatch.Alarm;
  readonly intakeBehindAlarm: cloudwatch.Alarm;
  readonly strandedTicketAlarm: cloudwatch.Alarm;
  readonly starvedQueueAlarm: cloudwatch.Alarm;
  readonly deferredWritesAlarm: cloudwatch.Alarm;
  readonly writeBudgetAlarm: cloudwatch.Alarm;
  /** Set once a DNS Firewall query-log group or a Network Firewall alert-log group is connected. */
  blockedEgressAlarm?: cloudwatch.Alarm;

  readonly #action: cloudwatch.IAlarmAction;
  readonly #watching = new Set<"dns" | "firewall">();

  constructor(scope: Construct, id: string, props: OperationalAlarmsProps) {
    super(scope, id);
    const account = Stack.of(this).account;

    // --- the topic: encrypted with a key CloudWatch may use, and published to only by CloudWatch alarms ---
    const key = new kms.Key(this, "AlarmTopicKey", {
      description: "Software factory: encrypts the operational alarm topic.",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "CloudWatchAlarmsPublishToTheTopic",
        principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
        actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
        resources: ["*"],
        conditions: { StringEquals: { "aws:SourceAccount": account } },
      }),
    );
    this.topic = new sns.Topic(this, "AlarmTopic", { displayName: "Software factory alarms", masterKey: key, enforceSSL: true });
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "CloudWatchAlarmsPublish",
        principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
        actions: ["sns:Publish"],
        resources: [this.topic.topicArn],
        conditions: { StringEquals: { "aws:SourceAccount": account } },
      }),
    );
    this.#action = new cwActions.SnsAction(this.topic);

    // An operator's address is a deploy-time choice, never part of the template.
    const email = new CfnParameter(this, "AlarmEmail", {
      type: "String",
      default: "",
      description: "Optional: an email address to subscribe to the factory's alarms. Leave empty to subscribe out of band.",
      allowedPattern: "^$|^[^@\\s]+@[^@\\s]+$",
    });
    email.overrideLogicalId("AlarmEmail");
    const hasEmail = new CfnCondition(this, "HasAlarmEmail", { expression: Fn.conditionNot(Fn.conditionEquals(email.valueAsString, "")) });
    const subscription = new sns.CfnSubscription(this, "AlarmEmailSubscription", { topicArn: this.topic.topicArn, protocol: "email", endpoint: email.valueAsString });
    subscription.cfnOptions.condition = hasEmail;

    // --- the Runner's stdout and stderr: kept for debugging, never alarmed on ---
    this.runnerLogs = new logs.LogGroup(this, "RunnerLogs", { retention: OPERATIONAL_LOG_RETENTION, removalPolicy: RemovalPolicy.DESTROY });

    // --- each Run's recorded outcome, counted from the core's log group ---
    props.coreLogs.addMetricFilter("RunOutcomes", {
      filterPattern: logs.FilterPattern.stringValue("$.message.event", "=", RUN_OUTCOME_EVENT),
      metricNamespace: METRICS_NAMESPACE,
      metricName: "RunOutcomes",
      metricValue: "1",
      dimensions: { Outcome: "$.message.outcome" },
      unit: cloudwatch.Unit.COUNT,
    });
    const outcomes = (outcome: string) =>
      new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName: "RunOutcomes", dimensionsMap: { Outcome: outcome }, statistic: "Sum", period: ALARM_PERIOD });

    // --- failed Runs: the core recorded one, or the workflow itself failed (e.g. releasing the Run failed too), less
    // the executions whose Run runFailed then finished (#43, ADR-0015). Each such runFailed leads the workflow to its
    // Fail state, so each recovered Run cancels exactly the one failed execution it caused, and any other failure in
    // the period still counts. A Run whose end failed again and was retried counts, whoever found it: the sweep's has
    // no failed execution of its own. ---
    const afterOutcome = (id: string, metricName: string, ...match: logs.JsonPattern[]) =>
      props.coreLogs.addMetricFilter(id, {
        filterPattern: logs.FilterPattern.all(logs.FilterPattern.stringValue("$.message.event", "=", RUN_FAILED_AFTER_OUTCOME_EVENT), ...match),
        metricNamespace: METRICS_NAMESPACE,
        metricName,
        metricValue: "1",
        unit: cloudwatch.Unit.COUNT,
      });
    afterOutcome("FailedRunsRecovered", RECOVERED_FAILED_RUNS, logs.FilterPattern.stringValue("$.message.by", "=", "runFailed"), logs.FilterPattern.booleanValue("$.message.finished", true));
    afterOutcome("RunsRetriedAfterOutcome", RETRIED_AFTER_OUTCOME, logs.FilterPattern.booleanValue("$.message.finished", false));
    const count = (metricName: string) => new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName, statistic: "Sum", period: ALARM_PERIOD });
    const workflowMetric = { statistic: "Sum", period: ALARM_PERIOD };
    this.failedRunAlarm = this.#alarm(
      "FailedRunAlarm",
      "A Run failed: the core recorded it as failed, or retried it because its end failed again, or its Run workflow execution failed, timed out or was aborted. " +
        "An execution whose Run runFailed then finished (ADR-0015) doesn't count.",
      new cloudwatch.MathExpression({
        label: "Failed Runs",
        expression: "FILL(recorded, 0) + FILL(retried, 0) + FILL(failed, 0) + FILL(timedOut, 0) + FILL(aborted, 0) - FILL(recovered, 0)",
        usingMetrics: {
          recorded: outcomes("failed"),
          retried: count(RETRIED_AFTER_OUTCOME),
          failed: props.workflow.metricFailed(workflowMetric),
          timedOut: props.workflow.metricTimedOut(workflowMetric),
          aborted: props.workflow.metricAborted(workflowMetric),
          recovered: count(RECOVERED_FAILED_RUNS),
        },
        period: ALARM_PERIOD,
      }),
    );

    // --- the merge race, per repo, for graphing: base moves per merge is (merge-queued + base-moved) / merged. A
    // review that can't merge at once queues its PR, and the lane merges main into it and verifies it again; a lane
    // Verify that finds main moved again ends base-moved. The lane handles both, and its Run cap escalates a PR that
    // keeps losing, so no alarm reads this (#43). ---
    props.coreLogs.addMetricFilter("MergeOutcomes", {
      filterPattern: logs.FilterPattern.all(
        logs.FilterPattern.stringValue("$.message.event", "=", RUN_OUTCOME_EVENT),
        logs.FilterPattern.any(...["merged", "merge-queued", "base-moved"].map((o) => logs.FilterPattern.stringValue("$.message.outcome", "=", o))),
      ),
      metricNamespace: METRICS_NAMESPACE,
      metricName: MERGE_OUTCOMES,
      metricValue: "1",
      dimensions: { Repo: "$.message.repo", Outcome: "$.message.outcome" },
      unit: cloudwatch.Unit.COUNT,
    });

    // --- stuck Runs: the sweep reclaimed a Run that stopped heartbeating ---
    this.stuckRunAlarm = this.#alarm("StuckRunAlarm", "A Run got stuck: it missed its heartbeats, and the sweep reclaimed its Claim and slot.", outcomes("heartbeat-lost"));

    // --- stalled intake: no poll has finished in 10 minutes. Polls failing, timing out or not running all look the
    // same here, and a missing metric counts as stalled. The poll cursor keeps the Tickets; this tells a human. ---
    props.coreLogs.addMetricFilter("PollsFinished", {
      filterPattern: logs.FilterPattern.stringValue("$.message.event", "=", POLL_EVENT),
      metricNamespace: METRICS_NAMESPACE,
      metricName: "PollsFinished",
      metricValue: "1",
      unit: cloudwatch.Unit.COUNT,
    });
    this.stalledIntakeAlarm = new cloudwatch.Alarm(this, "StalledIntakeAlarm", {
      alarmDescription: "No poll of GitHub has finished in 10 minutes: new Tickets and comments aren't being picked up. They will be once polls finish again (the poll cursor keeps them), so find out why polls are failing.",
      metric: new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName: "PollsFinished", statistic: "Sum", period: ALARM_PERIOD }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: STALLED_INTAKE_PERIODS,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    this.stalledIntakeAlarm.addAlarmAction(this.#action);
    this.stalledIntakeAlarm.addOkAction(this.#action);

    // --- intake behind: polls finish, but every one for 30 minutes stopped at its claim cap or read a cut listing
    // (#44). A backlog of 1,000 events drains in about 5 polls, so this means intake isn't catching up, which the
    // stalled-intake alarm can't see because polls still finish (#37). ---
    props.coreLogs.addMetricFilter("PollsBehind", {
      filterPattern: logs.FilterPattern.all(logs.FilterPattern.stringValue("$.message.event", "=", POLL_EVENT), logs.FilterPattern.booleanValue("$.message.caughtUp", false)),
      metricNamespace: METRICS_NAMESPACE,
      metricName: POLLS_BEHIND,
      metricValue: "1",
      unit: cloudwatch.Unit.COUNT,
    });
    const pollMetric = (metricName: string) => new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName, statistic: "Sum", period: ALARM_PERIOD });
    this.intakeBehindAlarm = new cloudwatch.Alarm(this, "IntakeBehindAlarm", {
      alarmDescription:
        `Every poll for ${INTAKE_BEHIND_PERIODS * 5} minutes stopped at its claim cap or read a cut listing (cutAt set) without catching up: a backlog is still draining, GitHub activity is arriving faster than intake claims it, ` +
        "or the poll cursor isn't moving. Compare the poll-finished entries' `next` across polls; if it doesn't advance, intake is stuck.",
      metric: new cloudwatch.MathExpression({
        label: "Share of finished polls that stopped behind",
        expression: "IF(FILL(finished, 0) > 0, FILL(behind, 0) / finished, 0)",
        usingMetrics: { finished: pollMetric("PollsFinished"), behind: pollMetric(POLLS_BEHIND) },
        period: ALARM_PERIOD,
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: INTAKE_BEHIND_PERIODS,
      datapointsToAlarm: INTAKE_BEHIND_PERIODS,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.intakeBehindAlarm.addAlarmAction(this.#action);
    this.intakeBehindAlarm.addOkAction(this.#action);

    // --- stranded Tickets: a sweep found a Ticket with no Run for 30 minutes after an outcome that called for one
    // (#38). Nothing in the factory recovers it, so any is worth a human's look; each sweep reports it again until then. ---
    props.coreLogs.addMetricFilter("StrandedTickets", {
      filterPattern: logs.FilterPattern.stringValue("$.message.event", "=", STRANDED_TICKET_EVENT),
      metricNamespace: METRICS_NAMESPACE,
      metricName: STRANDED_TICKETS,
      metricValue: "1",
      unit: cloudwatch.Unit.COUNT,
    });
    this.strandedTicketAlarm = new cloudwatch.Alarm(this, "StrandedTicketAlarm", {
      alarmDescription:
        "A Ticket has had no Run for 30 minutes, though its last Run's outcome called for another, and nothing escalated it: it is stranded (#38). " +
        "The core's stranded-ticket log entries name the Ticket, the Run and its outcome. Apply a Task label such as `agent:implement` to start it again, and find out what dropped it.",
      metric: new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName: STRANDED_TICKETS, statistic: "Sum", period: ALARM_PERIOD }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.strandedTicketAlarm.addAlarmAction(this.#action);
    this.strandedTicketAlarm.addOkAction(this.#action);

    // --- starved queue: under the stage order, new work goes last, so a queued implement or explore Run has waited
    // over an hour. Each sweep logs the oldest queued Run's wait per Task; no queued Run means no data, not a breach. ---
    props.coreLogs.addMetricFilter("QueueAge", {
      filterPattern: logs.FilterPattern.stringValue("$.message.event", "=", QUEUE_AGE_EVENT),
      metricNamespace: METRICS_NAMESPACE,
      metricName: OLDEST_QUEUED,
      metricValue: "$.message.oldestWaitMinutes",
      dimensions: { Task: "$.message.task" },
      unit: cloudwatch.Unit.NONE, // minutes; CloudWatch has no such unit
    });
    const oldestQueued = (task: string) =>
      new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName: OLDEST_QUEUED, dimensionsMap: { Task: task }, statistic: "Maximum", period: ALARM_PERIOD });
    this.starvedQueueAlarm = new cloudwatch.Alarm(this, "StarvedQueueAlarm", {
      alarmDescription:
        `A queued implement or explore Run has waited over ${STARVED_QUEUE_MINUTES} minutes for a slot. Freed slots go to Tickets already under way first (ADR-0009), ` +
        "so new work waits while there is more of that than slots: the factory is behind. It catches up on its own once a burst drains; if it doesn't, raise the cap or slow intake.",
      metric: new cloudwatch.MathExpression({
        label: "Oldest queued implement or explore Run (minutes)",
        expression: "MAX([FILL(implement, 0), FILL(explore, 0)])",
        usingMetrics: { implement: oldestQueued("implement"), explore: oldestQueued("explore") },
        period: ALARM_PERIOD,
      }),
      threshold: STARVED_QUEUE_MINUTES,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.starvedQueueAlarm.addAlarmAction(this.#action);
    this.starvedQueueAlarm.addOkAction(this.#action);

    // --- deferred GitHub writes: the paced writer deferred a write in every 5 minutes for 15 (ADR-0011). Short
    // deferrals in a burst are the pacer working; a quarter of an hour of them means the hourly budget is spent, or
    // GitHub keeps pushing back, and finished Runs are waiting to write. ---
    props.coreLogs.addMetricFilter("DeferredGitHubWrites", {
      filterPattern: logs.FilterPattern.stringValue("$.message.event", "=", WRITE_DEFERRED_EVENT),
      metricNamespace: METRICS_NAMESPACE,
      metricName: DEFERRED_WRITES,
      metricValue: "1",
      unit: cloudwatch.Unit.COUNT,
    });
    this.deferredWritesAlarm = new cloudwatch.Alarm(this, "DeferredWritesAlarm", {
      alarmDescription:
        `GitHub writes have been deferred for ${DEFERRED_WRITES_PERIODS * 5} minutes: the factory's hourly write budget is spent, or GitHub is rate-limiting it (ADR-0011). ` +
        "Finished Runs wait to write and new Tickets aren't started; both resume on their own as the budget recovers. If it doesn't clear, look for 403 or 429 answers in the core's github-call log entries.",
      metric: new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName: DEFERRED_WRITES, statistic: "Sum", period: ALARM_PERIOD }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: DEFERRED_WRITES_PERIODS,
      datapointsToAlarm: DEFERRED_WRITES_PERIODS,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.deferredWritesAlarm.addAlarmAction(this.#action);
    this.deferredWritesAlarm.addOkAction(this.#action);

    // --- the write budget running full: the last hour's GitHub writes at 90% of the budget or more for 30 minutes.
    // Admission fills the hour up to the budget by design, so a burst touches it. Staying there for half an hour means
    // the hour's writes, not slots, set the factory's pace (ADR-0011). Each poll and sweep logs the budget when
    // admission is on; with it off there is no data, which is no breach. ---
    const budgetFilter = (id: string, metricName: string, field: string) =>
      props.coreLogs.addMetricFilter(id, {
        filterPattern: logs.FilterPattern.stringValue("$.message.event", "=", WRITE_BUDGET_EVENT),
        metricNamespace: METRICS_NAMESPACE,
        metricName,
        metricValue: `$.message.${field}`,
        unit: cloudwatch.Unit.COUNT,
      });
    budgetFilter("GitHubWritesLastHour", WRITES_LAST_HOUR, "usedLastHour");
    budgetFilter("GitHubHourlyWriteBudget", HOURLY_WRITE_BUDGET, "hourlyBudget");
    const budgetStat = (metricName: string, statistic: string) => new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName, statistic, period: ALARM_PERIOD });
    this.writeBudgetAlarm = new cloudwatch.Alarm(this, "WriteBudgetAlarm", {
      alarmDescription:
        `The last hour's GitHub writes have stayed at ${WRITE_BUDGET_ALARM_PERCENT}% of the hourly write budget or more for ${WRITE_BUDGET_ALARM_PERIODS * 5} minutes (ADR-0011): ` +
        "the budget, not the Run cap, sets the factory's pace, and new Tickets wait at admission. Nothing is lost. " +
        "If this load is the new normal, raise the budget deliberately with -c githubHourlyWriteBudget (load test a4 drew no pushback at about 2,000 an hour); otherwise slow intake.",
      metric: new cloudwatch.MathExpression({
        label: "Last hour's GitHub writes, percent of the hourly budget",
        expression: "IF(FILL(budget, 0) > 0, 100 * FILL(used, 0) / budget, 0)",
        // The lowest count in each period, so every poll and sweep in it saw the hour that full.
        usingMetrics: { used: budgetStat(WRITES_LAST_HOUR, "Minimum"), budget: budgetStat(HOURLY_WRITE_BUDGET, "Maximum") },
        period: ALARM_PERIOD,
      }),
      threshold: WRITE_BUDGET_ALARM_PERCENT,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: WRITE_BUDGET_ALARM_PERIODS,
      datapointsToAlarm: WRITE_BUDGET_ALARM_PERIODS,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.writeBudgetAlarm.addAlarmAction(this.#action);
    this.writeBudgetAlarm.addOkAction(this.#action);

    if (props.dnsFirewallQueryLogs) this.watchDnsFirewallQueryLogs(props.dnsFirewallQueryLogs);
  }

  /**
   * Alarms on every query DNS Firewall blocks, from the Runner egress VPC's Resolver query-log group. Its retention is
   * the caller's; use OPERATIONAL_LOG_RETENTION. Call it once.
   */
  watchDnsFirewallQueryLogs(queryLogs: logs.ILogGroup): cloudwatch.Alarm {
    if (this.#watching.has("dns")) throw new Error("a DNS Firewall query-log group is already connected");
    this.#watching.add("dns");
    queryLogs.addMetricFilter("BlockedEgressQueries", {
      filterPattern: logs.FilterPattern.stringValue("$.firewall_rule_action", "=", "BLOCK"),
      metricNamespace: METRICS_NAMESPACE,
      metricName: BLOCKED_QUERIES,
      metricValue: "1",
      defaultValue: 0,
      unit: cloudwatch.Unit.COUNT,
    });
    return this.#blockedEgress();
  }

  /**
   * Alarms on every connection Network Firewall blocks, from its alert-log group (#13): connections to a domain off the
   * allow-list, and direct-IP connections, which DNS Firewall never sees. Same alarm as DNS Firewall's blocked queries.
   * Its retention is the caller's; use OPERATIONAL_LOG_RETENTION. Call it once.
   */
  watchNetworkFirewallAlertLogs(alertLogs: logs.ILogGroup): cloudwatch.Alarm {
    if (this.#watching.has("firewall")) throw new Error("a Network Firewall alert-log group is already connected");
    this.#watching.add("firewall");
    alertLogs.addMetricFilter("BlockedEgressConnections", {
      filterPattern: logs.FilterPattern.stringValue("$.event.alert.action", "=", "blocked"),
      metricNamespace: METRICS_NAMESPACE,
      metricName: BLOCKED_CONNECTIONS,
      metricValue: "1",
      defaultValue: 0,
      unit: cloudwatch.Unit.COUNT,
    });
    return this.#blockedEgress();
  }

  /** The one blocked-egress alarm, over both sources, made when the first is connected. */
  #blockedEgress(): cloudwatch.Alarm {
    const metric = (metricName: string) => new cloudwatch.Metric({ namespace: METRICS_NAMESPACE, metricName, statistic: "Sum", period: ALARM_PERIOD });
    this.blockedEgressAlarm ??= this.#alarm(
      "BlockedEgressAlarm",
      "A Runner tried to reach something off the egress allow-list: DNS Firewall blocked a query, or Network Firewall blocked a connection (a direct-IP one included).",
      new cloudwatch.MathExpression({
        label: "Blocked egress",
        expression: "FILL(queries, 0) + FILL(connections, 0)",
        usingMetrics: { queries: metric(BLOCKED_QUERIES), connections: metric(BLOCKED_CONNECTIONS) },
        period: ALARM_PERIOD,
      }),
    );
    return this.blockedEgressAlarm;
  }

  #alarm(id: string, description: string, metric: cloudwatch.IMetric): cloudwatch.Alarm {
    const alarm = new cloudwatch.Alarm(this, id, {
      alarmDescription: description,
      metric,
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(this.#action);
    return alarm;
  }
}
