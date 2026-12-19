# Operations runbook (AIF-403)

For the on-call owner of a deployed factory. It covers what each alarm means, how to look into it, what to do, how to stop the factory, and how to undo a bad merge.

**How to read the evidence.** Each fact carries a pointer like `infra/operational-alarms.ts:222`, taken from the code at the commit this file was written on. Line numbers drift: search for the quoted name if a line moved. Anything marked **UNVERIFIED** is not in this repo: it comes from general AWS or GitHub behaviour, or from a deployed stack this file could not read. Check it before relying on it. Narrative background is in [`docs/design/07-reliability-and-operations.md`](../design/07-reliability-and-operations.md).

**Who may do what** (fork rules, `AGENTS.md:5-12`). Reading logs, metrics and the ledger is open to anyone. Only a human runs `cdk deploy` / `cdk destroy`, creates AWS resources, or raises Bedrock quotas (`AGENTS.md:9`). A change to `src/config/target-repos.ts` that sets `autonomous: true`, or changes `requiredChecks` or `protectedPaths`, needs the owner's review (`AGENTS.md:11`). Never force-push `main` (`AGENTS.md:6`).

## 0. Before the first page

### 0.1 Where alarms arrive

- All alarms publish to one SNS topic, `AlarmTopic` (`infra/operational-alarms.ts:130`). It is encrypted, and only CloudWatch may publish (`:116-139`).
- Email is optional. Set the `AlarmEmail` stack parameter at deploy (`:143-152`) or subscribe out of band. With neither, nobody is told.
- Six alarms also send an OK message when they clear: StalledIntake, IntakeBehind, StrandedTicket, StarvedQueue, DeferredWrites, WriteBudget (`:241-242`, `:271-272`, `:293-294`, `:323-324`, `:347-348`, `:383-384`). FailedRun, StuckRun, BlockedEgress and the Bedrock spend alarms send only the alarm message (`:451`, `infra/bedrock-spend-alarms.ts:77`).
- Alarm names: the names in this file are the CDK construct IDs. The code sets no `alarmName` (confirmed by `cdk synth`: `AlarmName` is absent from every `AWS::CloudWatch::Alarm`), so the physical name is generated. List them with `aws cloudwatch describe-alarms --alarm-name-prefix SoftwareFactory` (**UNVERIFIED**: the prefix assumes the stack name `SoftwareFactory`, `AGENTS.md:56`).

### 0.2 Where the logs and state are

| What | Where | Evidence |
|---|---|---|
| Core Lambda log group (JSON entries, `message` is an object) | CfnOutput `CoreLogGroupName` | `infra/factory-stack.ts:127`, `:149`, `:306` |
| Run workflow (Step Functions, standard) | CfnOutput `RunWorkflowArn`; its history goes to the `RunWorkflowLogs` group, level ALL, no step data | `infra/factory-stack.ts:284-300`, `:307` |
| Runner stdout and stderr | `Operations/RunnerLogs` group; never alarmed on | `infra/operational-alarms.ts:155` |
| DNS Firewall query log, Network Firewall alert log | `RunnerResolverQueryLogs`, `RunnerEgressFirewallAlertLogs` groups (construct IDs from `cdk synth`; physical names generated) | `infra/operational-alarms.ts:393-424` |
| Ledger (DynamoDB, point-in-time recovery on, retained on stack delete) | table name is in the core Lambda's `LEDGER_TABLE` variable | `infra/factory-stack.ts:77-82`, `:151` |
| Log retention | 30 days | `infra/operational-alarms.ts:21` |

Find the table: `aws lambda get-function-configuration --function-name <core function> --query Environment.Variables.LEDGER_TABLE` (**UNVERIFIED**: standard AWS CLI; the function's physical name is generated, find it with `aws cloudformation describe-stack-resources --stack-name SoftwareFactory`).

In every query below, run it against the core log group. Lambda's JSON log format puts an object logged with `console.log(obj)` under `message`, which is why the alarm filters read `$.message.event` (`src/adapters/run-outcome-log.ts:33-34`, `infra/operational-alarms.ts:159`). The one line each invocation starts with is a `JSON.stringify`d string (`src/lambda/core-handler.ts:154`); how Lambda renders it is **UNVERIFIED**, so the queries below do not depend on it.

### 0.3 The log entries the alarms read

| `message.event` | Fields | Defined |
|---|---|---|
| `run-outcome` | `runId, repo, ticket, task, outcome, prUrl?, startedAt, finishedAt, durationMs, slotAcquiredAt?, queueWaitMs?, runnerStartedAt?, runnerStartMs?` | `src/adapters/run-outcome-log.ts:10-30` |
| `poll-finished` | `from, next, events, handled, caughtUp, cutAt?` | `src/lambda/core-handler.ts:164` |
| `queue-age` | `task, queued, oldestWaitMinutes` | `src/lambda/core-handler.ts:171` |
| `write-budget` | `by, hourlyBudget, usedLastHour, remaining, reserved, admitting, newWorkQueued` | `src/lambda/core-handler.ts:215-224` |
| `stranded-ticket` | `repo, ticket, runId, outcome?, idleMinutes` | `src/core/factory-core.ts:213-223` |
| `run-failed-after-outcome` | `runId, repo, ticket, task, outcome, by (runFailed or sweep), finished, error?` | `src/core/factory-core.ts:112-124` |
| `write-paced`, `write-deferred`, `write-pushback` | `step` plus `waitMs`; `reason, retryAt`; `status, until` | `src/adapters/github-app/paced-github.ts:49-51` |
| `github-call` | `step, repo?, method, path, status, write, durationMs, retryAfterSec?, rateLimitUsed?, rateLimitRemaining?, rateLimitResource?` | `src/adapters/github-app/github-calls.ts:12-47` |

Run outcomes: `pr-opened, pr-updated, verify-passed, verify-failed, merged, ready-for-review, base-moved, merge-refused, push-refused, changes-requested, handed-off, escalated, failed, heartbeat-lost, stale, merge-queued, checks-pending, checks-failed` (`src/core/ports.ts:338-356`).

## 1. Alarms

Each section: what fires it, how to check, what to do. Thresholds are CloudWatch periods of 5 minutes (`infra/operational-alarms.ts:27`) unless stated.

### 1.1 FailedRunAlarm

**Meaning.** A Run failed. It adds: `failed` outcomes, Runs retried because their end failed again, and Run workflow executions that failed, timed out or were aborted. It subtracts executions whose Run `runFailed` then finished again, because those are recovered (`infra/operational-alarms.ts:186-203`, `docs/design/07-reliability-and-operations.md:118-122`). Fires at 1 or more in one period (`:442-453`). A Run that fails is retried twice, then its Ticket is escalated (`src/core/factory-core.ts:253`, ADR-0012), so one alarm is not by itself an outage.

**Check.**

```
fields @timestamp, message.runId, message.repo, message.ticket, message.task, message.outcome
| filter message.event = "run-outcome" and message.outcome = "failed"
| sort @timestamp desc | limit 50
```

```
fields @timestamp, message.runId, message.by, message.outcome, message.finished, message.error
| filter message.event = "run-failed-after-outcome"
| sort @timestamp desc | limit 50
```

`finished = true` with `by = runFailed` is a recovery that cancels itself in the alarm; `finished = false` is a Run that was retried (`infra/operational-alarms.ts:182-183`). To find a failure the core never saw (the other source), list failed executions: `aws stepfunctions list-executions --state-machine-arn <RunWorkflowArn> --status-filter FAILED` (**UNVERIFIED**: standard AWS CLI). Then read the Runner's output for that Run in the `Operations/RunnerLogs` group (the entries carry the Run's job output, `docs/design/07-reliability-and-operations.md:99`).

**Do.**

1. One failed Run, retried and then merged or finished: no action.
2. The same Task failing across Tickets: read the Runner logs for the shared cause (image build, Bedrock throttling, GitHub token). If it keeps failing, use the emergency stop (section 4) before the retries spend more.
3. A Ticket that used its retries is escalated: go to section 2.
4. An alarm with no `failed` outcome behind it (query returns nothing) means a workflow execution failed without the core recording it, for example `runFailed` itself failing (`docs/design/07-reliability-and-operations.md:122`). Read the failed execution's history in Step Functions.
5. Rare false alarm: a recovered Run whose two signals fall on opposite sides of a 5-minute boundary alarms once (`docs/design/07-reliability-and-operations.md:122`).

### 1.2 StuckRunAlarm

**Meaning.** The sweep reclaimed a Run that stopped heartbeating (outcome `heartbeat-lost`); its Claim and slot are freed (`infra/operational-alarms.ts:222`). The heartbeat timeout is 5 minutes (`src/core/factory-core.ts:248`), and the sweep runs every 5 minutes (`infra/factory-stack.ts:335-338`). So a stuck Run is found within about 10 minutes (`docs/design/07-reliability-and-operations.md:68`).

**Check.**

```
fields @timestamp, message.runId, message.repo, message.ticket, message.task, message.durationMs
| filter message.event = "run-outcome" and message.outcome = "heartbeat-lost"
| sort @timestamp desc | limit 50
```

**Do.** The Run is retried like a failed one (ADR-0012), so a single hit needs no action. Repeated hits for one Task or repo: look at the Runner logs for that `runId` (the Runner stopped reporting; why is not derivable from the alarm, and the MicroVM's idle policy is in `src/adapters/microvm/limits.ts:28`). A hit right after a stop-and-restart of the schedules is expected (section 4.4). If the sweep itself is not running, the alarm cannot fire; check `StalledIntakeAlarm` and the `SweepSchedule` state (section 4).

### 1.3 StalledIntakeAlarm

**Meaning.** No poll has finished in 10 minutes: two periods under 1 `poll-finished` entry, and missing data counts as a breach (`infra/operational-alarms.ts:226-243`, `STALLED_INTAKE_PERIODS = 2` at `:30`). New Tickets, labels and comments are not being picked up. They are not lost: the poll cursor keeps them (ADR-0007, `docs/adr/0007-polls-read-from-a-cursor-in-the-ledger.md`).

**Expect this alarm after an emergency stop** that disables `PollSchedule` (section 4), because no polls means no entries.

**Check.**

```
fields @timestamp, message.from, message.next, message.events, message.handled, message.caughtUp, message.cutAt
| filter message.event = "poll-finished"
| sort @timestamp desc | limit 30
```

No rows in the last 10 minutes: polls are failing, timing out, or not scheduled. Then:

1. Is `PollSchedule` enabled? `aws scheduler get-schedule --name <poll schedule name> --query State` (**UNVERIFIED** command; the schedule's physical name is generated: `PollSchedule` in `infra/factory-stack.ts:325`, `State` is `ENABLED` in the synthesized template). Find the name with `aws scheduler list-schedules`.
2. Are polls erroring? Look at the core Lambda's `Errors` metric and its log group for stack traces around the missing minutes (**UNVERIFIED**: general Lambda behaviour). Known causes named in the design: one poison event, a GitHub App not installed on a listed repo (`README.md:64`), or GitHub refusing the deep `page=N` reads of `/issues/events` that a backlog needs (`docs/design/07-reliability-and-operations.md:164`).
3. GitHub credentials: the App key is only in Secrets Manager `software-factory/github-app-private-key` (`AGENTS.md:10`). A revoked key or a suspended App fails every poll (**UNVERIFIED**: inferred from how the core reads it, `infra/factory-stack.ts:122`).

**Do.** Fix the cause. When polls finish again the cursor resumes where it stopped and the backlog drains over several polls, oldest first (200 new Triggers per poll, `src/core/factory-core.ts:21`). If polls finish but the cursor does not move, go to 1.4 and section 3.

### 1.4 IntakeBehindAlarm

**Meaning.** Polls finish, but every finished poll for 30 minutes (six periods, `INTAKE_BEHIND_PERIODS`, `infra/operational-alarms.ts:37`) stopped at its claim cap or read a cut listing, so intake is not catching up (`:255-272`). The metric is `PollsBehind / PollsFinished` at 1 or more, from `poll-finished` entries with `caughtUp = false` (`:247-253`).

**Check.** Compare `next` across polls. A moving cursor means a backlog draining, which clears on its own.

```
fields @timestamp, message.next, message.cutAt, message.events, message.handled, message.caughtUp
| filter message.event = "poll-finished" and message.caughtUp = 0
| sort @timestamp desc | limit 30
```

(Whether Logs Insights compares a JSON boolean as `false` or `0` is **UNVERIFIED**: if the filter returns nothing, use `message.caughtUp = "false"` or drop the filter and read the column.)

**Do.**

- `next` advances each poll: wait. A backlog of 1,000 events drains in about 5 polls (`infra/operational-alarms.ts:244-246`).
- `next` does not advance: the cut is stuck. The design names two causes: more than 1,000 issues or comments filed before the cursor were updated after it, or hundreds of issue events share one second (`docs/design/07-reliability-and-operations.md:164`, ADR-0007). This needs a human to fix the cause or move the cursor item (section 3.3).

### 1.5 StrandedTicketAlarm

**Meaning.** A sweep found a Ticket with no Run for 30 minutes (`STRANDED_AFTER_MS`, `src/core/factory-core.ts:207`) after an outcome that called for another Run, and nothing escalated it. Nothing in the factory recovers it: each sweep reports it again until a human acts (`infra/operational-alarms.ts:274-294`, ADR-0017). Outcomes that leave a Ticket idle by design are not reported: `merged, ready-for-review, escalated, merge-refused, push-refused, checks-failed` (`src/core/factory-core.ts:210`). A Ticket in a merge lane is not reported either (ADR-0017).

**Check.**

```
fields @timestamp, message.repo, message.ticket, message.runId, message.outcome, message.idleMinutes
| filter message.event = "stranded-ticket"
| sort @timestamp desc | limit 50
```

Then read what the last Run did:

```
fields @timestamp, message.task, message.outcome, message.prUrl
| filter message.event = "run-outcome" and message.runId = "<runId from above>"
```

**Do.**

1. Restart the Ticket by applying a Task label (`agent:implement` or `agent:explore`, `src/core/factory-core.ts:41-44`) on GitHub. A Task label is a Trigger, it claims the Ticket and removes its idle record, and it resets the Run count (`:1359-1363`, `docs/adr/0017-the-sweep-reports-stranded-tickets-from-idle-records.md`). If the label is already on the Ticket, remove it and apply it again so GitHub records a new `labeled` event (**UNVERIFIED**: standard GitHub behaviour).
2. Do not stop there. A stranded Ticket means a bug the factory has no recovery for (ADR-0017). File the `runId`, `outcome` and `idleMinutes` as an issue on this fork.

### 1.6 StarvedQueueAlarm

**Meaning.** A queued `implement` or `explore` Run has waited more than 60 minutes for a slot (`STARVED_QUEUE_MINUTES`, `infra/operational-alarms.ts:46`; one period, `:308-324`). Freed slots go to Tickets already under way first, so new work waits when there is more under-way work than slots (ADR-0009). No queued Run means no data, which is not a breach.

**Check.**

```
fields @timestamp, message.task, message.queued, message.oldestWaitMinutes
| filter message.event = "queue-age"
| sort @timestamp desc | limit 30
```

Compare with the number of running Runs, and with `message.event = "write-budget"` (a short budget also holds new work back, `src/core/factory-core.ts:72-79`).

**Do.** A burst catches up on its own. The global cap is 10 Runs unless set by `-c maxConcurrentRuns=N` (1 to 100) (`src/core/factory-core.ts:247`, `infra/factory-stack.ts:133-136`). Raising it is a deploy and can raise Bedrock spend, so it is a human decision (`AGENTS.md:9`). Otherwise slow intake: remove the `agent:*` labels from Tickets you want to hold, or use section 4. Load tests over about 50 Tickets on one repo are expected to fire this alarm (`docs/design/07-reliability-and-operations.md:116`).

### 1.7 DeferredWritesAlarm

**Meaning.** The paced GitHub writer deferred a write in each of three 5-minute periods running, so 15 minutes (`infra/operational-alarms.ts:51`, `:336-348`). The hourly write budget is spent, or GitHub is rate-limiting. Finished Runs wait to write and new Tickets are not started; both resume as the budget recovers (ADR-0011). A waiting Run heartbeats meanwhile, so the sweep leaves it alone (`src/lambda/core-handler.ts:183-186`), and the workflow retries `runFinished` for up to about an hour (`docs/design/07-reliability-and-operations.md:16`, `:42`).

**Check.**

```
fields @timestamp, message.step, message.reason, message.retryAt
| filter message.event = "write-deferred"
| sort @timestamp desc | limit 50
```

`reason` is `backlog`, `hourly-budget` or `rate-limited` (`src/adapters/github-app/paced-github.ts:31`). For GitHub pushing back, the alarm text says to look for 403 or 429 answers (`infra/operational-alarms.ts:339`):

```
fields @timestamp, message.step, message.repo, message.method, message.path, message.status, message.retryAfterSec, message.rateLimitRemaining
| filter message.event = "github-call" and message.status in [403, 429]
| sort @timestamp desc | limit 50
```

```
fields @timestamp, message.step, message.status, message.until
| filter message.event = "write-pushback"
```

**Do.** If it clears, nothing. If it does not: `runFinished` is retried for up to about an hour, then the Run goes to `runFailed` (`docs/design/07-reliability-and-operations.md:16`, `:42`). Reduce load (section 4) and let the budget recover. Raising `-c githubHourlyWriteBudget` (default 450, 1 to 5,000) is a deliberate human deploy (`src/core/write-budget.ts:22`, `infra/factory-stack.ts:131-132`).

### 1.8 WriteBudgetAlarm

**Meaning.** The last hour's GitHub writes stayed at 90% or more of the hourly budget for 30 minutes (six periods; `WRITE_BUDGET_ALARM_PERCENT`, `WRITE_BUDGET_ALARM_PERIODS`, `infra/operational-alarms.ts:66-69`, `:365-384`). The budget, not the Run cap, now sets the factory's pace and new Tickets wait at admission. Nothing is lost. No data when admission is off; that is not a breach (`:350-353`).

**Check.**

```
fields @timestamp, message.by, message.hourlyBudget, message.usedLastHour, message.remaining, message.reserved, message.admitting, message.newWorkQueued
| filter message.event = "write-budget"
| sort @timestamp desc | limit 30
```

**Do.** If the load is the new normal, a human raises `-c githubHourlyWriteBudget` (the alarm text cites load test a4, about 2,000 an hour without pushback, `infra/operational-alarms.ts:369`). Otherwise slow intake. A load test that holds the budget full for half an hour is expected to fire it (`docs/design/07-reliability-and-operations.md:116`).

### 1.9 BlockedEgressAlarm

**Meaning.** A Runner tried to reach something off the egress allow-list: DNS Firewall blocked a query (`firewall_rule_action = "BLOCK"`) or Network Firewall blocked a connection, a direct-IP one included (`$.event.alert.action = "blocked"`) (`infra/operational-alarms.ts:393-440`). The only internet destination allowed is `registry.npmjs.org` (`infra/runner-egress-firewall.ts:25`). Treat a hit as a possible sign of agent code or a dependency misbehaving until shown otherwise. Fires at 1 or more in one period.

**Check.** Against the DNS Firewall query-log group (`RunnerResolverQueryLogs`):

```
fields @timestamp, @message
| filter firewall_rule_action = "BLOCK"
| sort @timestamp desc | limit 50
```

Against the Network Firewall alert-log group (`RunnerEgressFirewallAlertLogs`):

```
fields @timestamp, @message
| filter event.alert.action = "blocked"
| sort @timestamp desc | limit 50
```

The two filter fields are from the code. The other fields in those entries (queried name, source IP, signature) are standard Route 53 Resolver and Suricata log fields and are **UNVERIFIED** here: read a raw entry first. Match the timestamp to the Run that was live then (`run-outcome` entries, `startedAt` to `finishedAt`).

**Do.**

1. Find the Run and the Ticket. Read its Runner log. A legitimate tool that needs a new host is a design change: a human edits `RUNNER_INTERNET_ALLOW_LIST` (`infra/runner-egress-firewall.ts:25`) and deploys. Do not widen it to quiet the alarm.
2. An unexplained block is a security event (`docs/design/06-security.md`): use the emergency stop (section 4), keep the logs (30 day retention, `infra/operational-alarms.ts:21`), and tell the owner.

### 1.10 Bedrock spend alarms

Covered in section 5.

## 2. Escalated tickets

The factory hands a Ticket or PR to a human with a label and one comment. **Labels** (`src/core/factory-core.ts`):

| Label | On | Meaning | Set at |
|---|---|---|---|
| `ready-for-human` | Ticket | The factory stopped working on it | `:39`, applied in `handToHuman` `:1245-1248` |
| `factory:needs-human-merge` | PR | The factory must not, or could not, merge it | `:33`; `:320`, `:693`, `:733`, `:778` |
| `agent:implement`, `agent:explore` | Ticket | Task labels; a human applying one is the way back | `:41-44` |

The factory never removes any label (the ports have `labelTicket` and `labelPullRequest` only, `src/core/ports.ts:227`, `:237`). Remove them yourself when you resolve a case.

### 2.1 Find them

On GitHub, per Target repo: `gh issue list --repo <owner/name> --label ready-for-human --state open` and `gh pr list --repo <owner/name> --label factory:needs-human-merge --state open` (**UNVERIFIED**: standard `gh` usage; label names are from the code). From the factory's side:

```
fields @timestamp, message.repo, message.ticket, message.task, message.outcome, message.prUrl, message.runId
| filter message.event = "run-outcome" and message.outcome in ["escalated","push-refused","merge-refused","checks-failed","ready-for-review"]
| sort @timestamp desc | limit 100
```

### 2.2 What each outcome means and what to do

| Outcome | Why | Read | Do |
|---|---|---|---|
| `escalated`, cause run cap | The Ticket used its Run cap: 10 Runs, or 15 in the merge lane (`src/core/factory-core.ts:249-251`, `:1229-1241`). Only the first Run over the cap comments | The Ticket's comment; the Runs' logs | Decide if the Ticket is worth more Runs. If yes, apply `agent:implement` (resets the count, `:1240`). Comments alone do not restart it |
| `escalated`, cause failures | A Run failed three times in a row (initial try plus `DEFAULT_MAX_RUN_RETRIES = 2`, `:253`, `:1217-1227`) | `failed` / `heartbeat-lost` entries for the Ticket (sections 1.1 and 1.2), the Runner logs | Fix the cause first (image, quota, token), then apply `agent:implement` |
| `push-refused` | GitHub refused the Run's push to `agent/<n>` for a reason other than the branch moving (branch protection, permissions). The commits are kept in the outcome's bundle (`:572-585`) | The Ticket comment gives the commit SHA | Fix permissions or protection on the repo, then apply a Task label. The work is not lost |
| `merge-refused` | Review and Verify passed, GitHub refused the fast-forward of `main` (`:731-740`). PR is labelled `factory:needs-human-merge` and taken out of draft | The Ticket comment gives the reason GitHub gave | A human merges the PR in GitHub, or fixes the protection rule and merges |
| `checks-failed` | A required independent check failed, or never reported within `requiredCheckTimeoutMinutes` (default 30) (`:710-725`, `:777-785`, ADR-0019) | The Ticket comment lists each failed check with its link | Look at why Verify and the independent check disagree: ADR-0019 says that is a signal Verify may have been forged, the environment differs, or the check is flaky. If noise, re-run the job and merge the PR yourself |
| `ready-for-review` | Review and Verify passed. Either the repo is not Autonomous, or the PR changes what Verify runs or deletes or skips tests (`:689-700`) | The Ticket comment says which; the PR carries `factory:needs-human-merge` when it is the second case | Review and merge by hand. This is the normal path on a non-Autonomous repo |
| `checks-pending` | Not an escalation: the PR holds the merge lane's turn until its checks report; each sweep looks again (ADR-0019) | | Wait up to `requiredCheckTimeoutMinutes` |

A human merge on a `factory:needs-human-merge` PR is a fast review of what the PR changes to Verify (`src/core/human-merge.ts:33-55`): read the diff of `.factory/**`, scripts, test config and tests before merging.

## 3. Replaying stalled intake

Intake reads GitHub from a cursor kept in the Ledger (ADR-0007). Replaying is rarely needed: a stalled poll loses nothing.

### 3.1 When to do nothing

Polls fail or are missing (1.3), or are finishing behind (1.4): fix the cause and wait. The cursor moves only past events a poll handled, never backwards, and a failed poll moves nothing (`docs/adr/0007-polls-read-from-a-cursor-in-the-ledger.md`, `src/adapters/dynamodb-ledger.ts:363-380`). The backlog drains oldest first at up to 200 new Triggers per poll (`src/core/factory-core.ts:21`).

### 3.2 Starting one Ticket by hand

If one Ticket was missed or needs a restart, apply a Task label (section 1.5, step 1). Trigger IDs make rereading an event harmless, so the same event is never claimed twice (`src/adapters/dynamodb-ledger.ts:133`, ADR-0007).

### 3.3 Moving the cursor (human, last resort)

When polls finish but `next` never advances (1.4), or after fixing a poison event you want the poll to skip past:

1. **Stop polls first** so nothing races the edit: disable `PollSchedule` (section 4.2).
2. Read the cursor. It is one item: partition key `POLL`, sort key `CURSOR`, attribute `from`, an ISO timestamp (`src/adapters/dynamodb-ledger.ts:358-361`). The core sets no `keyPrefix`, so the key is literal (no match for `keyPrefix` in `src/lambda/core-handler.ts`).

   ```
   aws dynamodb get-item --table-name <LEDGER_TABLE> --consistent-read \
     --key '{"pk":{"S":"POLL"},"sk":{"S":"CURSOR"}}'
   ```
3. Decide the direction. **Moving it back** replays events: safe, because Triggers already in the Ledger are no-ops (`:133`), but it re-reads every listing from that time and costs GitHub rate limit. **Moving it forward** skips events for good: only do it past a known poison event, and list what you skip. The core's own update only ever moves it forward (`ConditionExpression: "attribute_not_exists(#from) OR #from < :at"`, `:369-377`), so a backwards move needs a direct write:

   ```
   aws dynamodb update-item --table-name <LEDGER_TABLE> \
     --key '{"pk":{"S":"POLL"},"sk":{"S":"CURSOR"}}' \
     --update-expression 'SET #f = :t' --expression-attribute-names '{"#f":"from"}' \
     --expression-attribute-values '{":t":{"S":"<ISO-8601 UTC timestamp, same format as the stored value>"}}'
   ```
   The `aws dynamodb` syntax is **UNVERIFIED** (standard CLI); the item key and attribute are from the code. Copy the stored value's format exactly: the core compares timestamps as strings (`:366`). Writing to the Ledger by hand is a human action; take a DynamoDB backup or note the old value first (point-in-time recovery is on, `infra/factory-stack.ts:80`).
4. Re-enable `PollSchedule` and watch `poll-finished` entries (1.3 query): `next` must advance.

First poll with no cursor reads the last 5 minutes only (ADR-0007), so never delete the item to "start over".

## 4. Emergency stop

### 4.1 What there is, and is not

There is **no kill switch in the code**: no flag, parameter or environment variable pauses the factory. (`grep` for `disabled`, `paused`, `ScheduleState` and `enabled:` over `infra/` and `src/` finds nothing relevant.) The factory has no long-lived process: every entry point is a Lambda invocation (`docs/design/07-reliability-and-operations.md:3`). So stopping it means stopping what starts those invocations. Three EventBridge Scheduler schedules do (`infra/factory-stack.ts:325-338`), confirmed by `cdk synth` (all `State: ENABLED`, no `Name`, default group, `MaximumRetryAttempts: 0`):

| Construct ID | Rate | Input | Effect when disabled |
|---|---|---|---|
| `PollSchedule` | 1 minute | `{"action":"poll"}` | No new Tickets, labels or comments are read. Nothing new starts. The cursor keeps what GitHub holds |
| `SweepSchedule` | 5 minutes | `{"action":"sweep"}` | No reclaim of stuck Runs, no lane repair, no queue start, no stranded report |
| `SnapshotSchedule` | 10 minutes | `{"action":"snapshotTick"}` | No Runner snapshot rebuilds. New Runs keep using the last snapshot |

**Runs already started keep going.** An in-flight Run is driven by its Step Functions execution through the `RunStarted` EventBridge rule (`infra/factory-stack.ts:312-322`, state `ENABLED` in the synthesized template), not by the schedules. It will heartbeat, collect and call `runFinished` on its own, and so can still write to GitHub and, on an Autonomous repo, merge. To stop those too, see 4.3.

### 4.2 Stop intake (the standard stop)

Disable `PollSchedule` and `SweepSchedule`. `SnapshotSchedule` only matters for cost and may stay on unless the stop is about an image problem.

The command exists, but its exact use here is **UNVERIFIED** (not run; this runbook only reads the stack). `update-schedule` replaces the whole schedule, so read it, then send it back with `State` set to `DISABLED`:

```
aws scheduler list-schedules                       # find the three physical names
aws scheduler get-schedule --name <name>           # copy ScheduleExpression, FlexibleTimeWindow, Target
aws scheduler update-schedule --name <name> --state DISABLED \
  --schedule-expression 'rate(1 minute)' --flexible-time-window Mode=OFF \
  --target '<the Target object from get-schedule, unchanged>'
```

Omitting a field resets it, so pass every field back. The console's schedule page has an enable/disable toggle (**UNVERIFIED**). Record the disable time: after a restart, the sweep will treat every Run that was in flight as having stopped heartbeating (4.4).

Side effects of the stop, all expected: `StalledIntakeAlarm` fires about 10 minutes after polls stop, because missing data is a breach (`infra/operational-alarms.ts:239`); the Queue and budget alarms go quiet.

**CloudFormation owns the schedules.** A later `cdk deploy` re-applies the template, in which the schedules are `ENABLED` (confirmed by synth), and so turns the factory back on. Do not let a deploy run during a stop unless you mean that.

### 4.3 Stop Runs in flight

Needed when the stop is about spend or a Runner doing something wrong. All commands are standard AWS CLI and **UNVERIFIED** against this stack; the state machine ARN is the `RunWorkflowArn` output (`infra/factory-stack.ts:307`).

```
aws stepfunctions list-executions --state-machine-arn <RunWorkflowArn> --status-filter RUNNING
aws stepfunctions stop-execution --execution-arn <arn> --cause "emergency stop"
```

Consequences from the code: a stopped (aborted) execution counts as a failed Run in `FailedRunAlarm` (`infra/operational-alarms.ts:197-198`). The Run's Claim and slot are not released by the stop, because only `runFailed`, the workflow's Catch, or the sweep release them (`infra/factory-stack.ts:277-281`). The MicroVM is only terminated when the Run ends through the core's end path (`docs/design/07-reliability-and-operations.md:23`), so confirm in the Lambda MicroVM console that none is left running (**UNVERIFIED**: no code path was read that stops one on an aborted execution).

To also stop new executions from starting off queued Runs, disable the `RunStarted` rule on the factory's event bus: `aws events disable-rule --event-bus-name <bus> --name <rule>` (**UNVERIFIED** CLI; `infra/factory-stack.ts:312`). Disabling it strands any Run that wins a Claim, until you re-enable it and the sweep reclaims it.

Blunter levers that are not in the code and that this runbook does not recommend: setting the core Lambda's reserved concurrency to 0 would also stop `runFinished` and `runFailed` callbacks, and removing the GitHub App from a repo fails every call to it (**UNVERIFIED**).

### 4.4 Restart

1. Fix the reason you stopped. If it was autonomy or spend, change it first (section 5 for spend, section 6 for autonomy).
2. Enable `SweepSchedule` first and let one sweep finish. Any Run left in flight or stopped is reclaimed as `heartbeat-lost` and retried or escalated (`docs/design/07-reliability-and-operations.md:72-77`). Expect a `StuckRunAlarm` and possibly a `FailedRunAlarm` for each.
3. Then enable `PollSchedule`. The cursor reads everything from the stop onward, so Tickets filed during the stop are picked up (3.1), at up to 200 per poll.
4. Re-enable `SnapshotSchedule` if you disabled it.
5. Watch `poll-finished` entries (1.3) and the alarms for 30 minutes.

If a stop must outlast a deploy, or must be permanent (decommission), that is a CloudFormation change by a human (`cdk destroy` is human-only, `AGENTS.md:9`). The Ledger is retained on stack deletion (`infra/factory-stack.ts:81`).

## 5. Spend runaway

### 5.1 The alarms

There is one alarm per application inference profile, one for each Task and model pair (`infra/bedrock-spend-alarms.ts:49-79`). A `cdk synth` of the current stack gives four, with construct IDs starting `RunnerBedrockSpend`: `explore` on `claude-sonnet-5-5`, `implement` on `claude-opus-5-5`, `review` on `claude-sonnet-5-5`, `rework` on `claude-opus-5-5`.

- **Fires when** the estimated hourly spend for that profile reaches `BedrockSpendAlarmUsdPerHour` (stack parameter, default 20, minimum 0; `infra/bedrock-spend-alarms.ts:42-47`). One period of one hour (`:26`, `:74`).
- **How it is computed.** Bedrock's own `AWS/Bedrock` token metrics (`InputTokenCount`, `OutputTokenCount`, `CacheWriteInputTokenCount`, `CacheReadInputTokenCount`), weighted by the USD-per-million-token prices at `infra/bedrock-spend-alarms.ts:20-23` (opus: 4 / 20 / 5 / 0.2; sonnet: 2 / 10 / 2.5 / 0.1 for input / output / cache write / cache read). The code says these are first-party list prices and that Bedrock's cross-region prices may differ: the alarm is a **tripwire, not billing** (`:15-19`). Both the profile ARN and the profile ID are summed as the `ModelId` dimension because which one Bedrock uses is undocumented (`:50-51`).
- **Source is outside the Runner.** No Runner role can write metrics, so a Run cannot silence it (`:4-6`).
- The alarm text names the second cause: *if no Runs explain it, the profile's execution role may be in use elsewhere* (`:70`), meaning stolen credentials.

### 5.2 Check

1. Does the spend match Runs? Count recent Runs and their length:

   ```
   fields @timestamp, message.task, message.repo, message.ticket, message.runId, message.durationMs
   | filter message.event = "run-outcome"
   | stats count(*) as runs, sum(message.durationMs)/60000 as minutes by message.task, bin(1h)
   | sort bin(1h) desc
   ```
   Many `rework` or `implement` Runs on one Ticket, or a Ticket cycling through the merge lane (cap of 15 Runs, `src/core/factory-core.ts:249-251`), is a loop. Look at `message.ticket`.
2. Compare to the CloudWatch graph of the four token metrics for that profile (`AWS/Bedrock`, dimension `ModelId` = profile ARN or ID). Which Task and model alarmed tells you which stage is burning tokens (`:69-71`).
3. **No Runs explain it:** treat as a credential problem. Check CloudTrail for `bedrock:InvokeModel` calls by the profile's execution role from outside the Runner VPC (**UNVERIFIED**: standard AWS, not in the repo), and go to 5.4.

### 5.3 Do

1. **Stop the spending:** emergency stop (section 4), including 4.3 if Runs are live. Raising or lowering a cap, or a quota, is a deploy or a quota change, and is human-only (`AGENTS.md:9`).
2. **Find the loop.** Escalate or hold the offending Ticket: remove its `agent:*` label and add `ready-for-human` (humans may label; the factory only reads `agent:*` as Triggers, `src/core/factory-core.ts:1349-1363`).
3. **Right-size.** After the cause is gone: lower `maxConcurrentRuns` (`-c`, human deploy, `infra/factory-stack.ts:133-136`), or raise `BedrockSpendAlarmUsdPerHour` deliberately if the load is real. The alarm is a tripwire, not a cap: nothing in the stack stops Bedrock calls at that threshold. An AWS Budget with an action is not in the code (**UNVERIFIED**; `AIF-003` in `docs/ai-factory/ROADMAP.md` is the open task for budget alerts).
4. Tell the owner. Never raise Bedrock quotas as a fix (`AGENTS.md:9`).

### 5.4 Suspected stolen credentials

Stop (section 4). Do not rotate or delete things from this runbook: have a human rotate the profile's execution role and review CloudTrail (**UNVERIFIED**; no rotation procedure is in the repo). The GitHub App key lives only in Secrets Manager (`AGENTS.md:10`); if it may be exposed, rotating it is a human GitHub and Secrets Manager action.

## 6. Roll back a bad autonomous merge

### 6.1 What a merge is

On an Autonomous repo, once review and Verify pass, the factory **fast-forwards `main` to the exact commit Verify passed** (`src/core/factory-core.ts:703-749`, ADR-0004). There is no merge commit and no squash: the PR's commits sit on `main` with their original SHAs. The factory never force-pushes `main` (ADR-0004), and neither may you (`AGENTS.md:6`). So rollback is a **forward revert**, not a reset.

Only `src/config/target-repos.ts` makes a repo Autonomous, and it is baked into the core Lambda's image (`src/config/target-repos.ts:3-5`). A registry entry with no `autonomous: true` hands every PR to a human (`src/core/factory-core.ts:692`, `:698`).

### 6.2 Contain first

1. **Stop further merges** now: disable `PollSchedule` and `SweepSchedule` (4.2). In-flight Runs can still merge: also stop Run executions on that repo (4.3).
2. If the cause is an independent-check or Verify weakness, remember that a PR that changes what Verify runs needs a human merge (`:688-700`, `src/core/human-merge.ts`), and a gated repo's CI workflow paths are protected paths (ADR-0019). A bad merge that touched those paths means the gate itself failed: tell the owner.

### 6.3 Find what merged

```
fields @timestamp, message.repo, message.ticket, message.runId, message.prUrl, message.outcome
| filter message.event = "run-outcome" and message.outcome = "merged" and message.repo = "<owner/name>"
| sort @timestamp desc | limit 50
```

The Ticket also carries a comment: *"The factory merged PR #N by fast-forwarding `main` to <sha>, the commit review and Verify passed."* (`src/core/factory-core.ts:743-747`). Check the commits in git: `git log --oneline origin/main` and `gh pr view <N> --json commits` (**UNVERIFIED**: standard git and `gh`). A lane merge can include a merge of `main` into the PR branch (ADR-0008); the PR's commit range ends at the SHA in the comment.

### 6.4 Revert

All of this is on the **target repo**, not on this fork, and by a human (or an agent on that repo's own process), not by the factory.

1. Branch from current `main`. Revert the PR's commits in reverse order, `git revert --no-edit <oldest>^..<newest>` over the PR's range (**UNVERIFIED** range; choose it from `git log` by hand). If merges landed after the bad one, revert only the bad PR's commits: later PRs were verified on top of them, so run the repo's check (`.factory/check.sh`, `src/core/human-merge.ts:14`) on the result.
2. Open a PR with the revert. The branch name must **not** be `agent/<n>`: the factory owns that namespace (`src/core/factory-core.ts:1378-1385`). A normal human branch is ignored by the factory's intake. Merge it by hand, through the repo's normal protection.
3. **Do not re-run the Ticket yet.** Its Run history is the evidence. Once the revert is merged, comment on the Ticket, and only then apply `agent:implement` if you want another attempt (this resets the Run count, `:1359-1363`).

### 6.5 Close the gap

- Ask why Verify and review passed. Is the check too weak, did the PR touch something the check cannot see? Fix that in the Target repo's `.factory/check.sh` by a PR (a change to `.factory/**` needs a human merge by design, `src/core/human-merge.ts`).
- If the repo should not merge by itself any more: set `autonomous: false`, or remove the entry, in `src/config/target-repos.ts`. This changes the autonomy switch, so it needs the owner's review (`AGENTS.md:11`) and a human deploy (`AGENTS.md:9`).
- Consider adding an independent check (`requiredChecks`, ADR-0019, `src/config/target-repos.ts:13-17`): the Runner cannot forge it. A change to `requiredChecks` also needs the owner (`AGENTS.md:11`). Follow ADR-0019's rollout order: the workflow first, then the registry entry, then branch protection (`docs/design/07-reliability-and-operations.md:161`).
- File the incident (what merged, the revert PR, the hole in the gate) as an issue on this fork.
- Restart the factory (4.4) only after the gap is closed or the repo is non-Autonomous.

## 7. Not covered, not verified

- **A notification channel beyond email.** Only the `AlarmEmail` parameter is in the code (`infra/operational-alarms.ts:143-152`).
- **Pager, escalation chain, on-call schedule.** None in the repo.
- **AWS Budgets and cost caps.** Not in the code (see `AIF-003`).
- **Backup and restore of the Ledger.** Point-in-time recovery is enabled (`infra/factory-stack.ts:80`), but no restore procedure was written or tested. A restore replaces the cursor, claims, slots and idle records together: do it only with the schedules disabled, and with the owner.
- **Every AWS CLI command in this file** is standard AWS CLI syntax that was not run against a deployed stack. This runbook was written from the code and from `cdk synth` output only. Run each once in a quiet moment before you need it.
