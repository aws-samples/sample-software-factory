# 07 Reliability and operations

The factory has no long-lived process. Every entry point is a short Lambda invocation that reads the Ledger, makes conditional writes, and may crash at any point. Correctness rests on three properties:

1. **Every write is idempotent or conditional.** Trigger IDs, Handoff IDs derived from Run IDs, outcomes recorded once, compare-and-swap pushes and fast-forwards.
2. **Every Claimed Run is findable.** A Claimed Run is always queued (`listQueued`), holding a slot (`listRunning`), or ended (ADR-0016).
3. **Something always comes back.** The poll runs every minute and the sweep every 5. The Run workflow repeats `runFinished` and falls back to `runFailed`.

## Failure paths

```mermaid
flowchart TD
    subgraph wfFail [Run workflow]
        step["StartRunner / CheckRunner /<br/>Heartbeat / CollectRunner"] -- error --> rf
        fin["RunFinished"] -- "transient: 3 tries, about 7 s" --> fin
        fin -- "deferred / rate-limited:<br/>up to 100 tries, about 1 h" --> fin
        fin -- "other error, or retries spent" --> rf["ReleaseFailedRun → runFailed"]
    end
    subgraph sweepFail [Sweep, every 5 min]
        hb["SLOT lastSeenAt older than 5 min"] --> hl["endUnfinished: heartbeat-lost"]
    end
    rf --> eu["endUnfinished: failed"]
    eu & hl --> term["terminate MicroVM;<br/>recordOutcome (first one wins)"]
    term --> rec{"recorded outcome?"}
    rec -- "failed / heartbeat-lost" --> retry["freeClaimAndRetry"]
    rec -- "a finished outcome<br/>(failed after its work)" --> again["finishRun again (ADR-0015)"]
    again -- ok --> done1([Handoff raised, lane moved])
    again -- throws --> retry
    retry --> follow{"Triggers coalesced?"}
    follow -- yes --> fu([follow-up Run on newer intent])
    follow -- no --> rt["claim retry:&lt;runId&gt;<br/>retry = n + 1"]
    rt --> cap{"retry > 2 or over Run cap?"}
    cap -- no --> q([queued, runs like any Run])
    cap -- yes --> esc(["Escalation:<br/>ready-for-human + comment"])
```

### Retries and repeats (ADR-0011, ADR-0012, ADR-0014, ADR-0015)

| Mechanism | Scope | Same Run? | Counts toward caps? |
|---|---|---|---|
| RunFinished retry on `GitHubTransientError` and Lambda service errors | Network errors, 5xx, git transport errors: 3 tries, 2 s doubling, full jitter | yes | no |
| RunFinished retry on `GitHubWriteDeferred` and `GitHubRateLimitedError` | Write budget or GitHub pushback: about 1 h. The core heartbeats the Run before rethrowing. | yes | no |
| Ledger conflict retry | `TransactionConflict`: 8 tries, 25 ms to 1 s, full jitter | n/a | no |
| Installation token refresh | A 401 on a step drops the token and resends once | n/a | no |
| **Retry** (`retry:<runId>`) | A Run that ended `failed` or `heartbeat-lost` with nothing coalesced | **no, a new Run** | yes |
| Lane Verify retry | A failed lane Verify gives up the turn and keeps its place | new Run | the lane cap |
| Finish again | `runFailed` or the sweep finds a finished outcome already recorded | yes | no |

`runFinished` is safe to repeat at every step (`test/core/run-finished-repeat.test.ts`). The worst a repeat can do is post a second check run, review or comment, or skip a status comment.

### Crash safety (ADR-0016)

`freeClaimAndSlot` orders its writes so that a crash between any two leaves something to find:

```mermaid
sequenceDiagram
    participant C as Core
    participant L as Ledger
    C->>L: 1. release(run): Claim freed
    Note right of L: crash here: SLOT still held,<br/>so the sweep ends the Run again
    C->>L: 2. claimFollowUp / claim(Handoff or retry): queued
    Note right of L: crash here: same, and the IDs<br/>make the repeat's claims no-ops
    C->>L: 3. releaseSlot(run)
    Note right of L: crash here: next Runs are queued,<br/>so the next startQueued starts them
    C->>L: 4. startQueued (excluding step 2's Runs), then start them
```

`test/core/crash-safety.test.ts` crashes the Ledger at every call in turn, across a poll, a sweep, `runFailed`, an implement end, a review into the lane and a lane Verify's merge. It then rebuilds the core on the same state and checks that every Ticket ends merged or escalated. A crash costs at most a heartbeat timeout plus a sweep, about 10 minutes.

### What the sweep does

Every 5 minutes, `sweep`:

1. ends every Run whose slot's `lastSeenAt` is older than 5 minutes (`heartbeat-lost`), with retry or finish-again as above;
2. repairs merge lanes: frees stuck turns, drops PRs away over 10 minutes with no Run in flight, and starts idle lanes;
3. hands free slots to the queue (`startQueued`), escalating queued Runs over a cap;
4. logs `queue-age` for each Task, `write-budget`, and `run-failed-after-outcome`.

### Intake durability (ADR-0007)

The poll cursor moves only past events a poll handled. A failed poll moves nothing. A poll stops after claiming 200 new Triggers, so a backlog drains over several polls. Events it reads again, or refuses, don't count, so ties at the cursor's timestamp can't hold it in place (#37). An outage of any length delays Tickets but loses none, as long as GitHub still lists the activity. The adapter reads at most 10 pages of 100 per listing. A longer window is a backlog: the adapter reads its oldest part and returns it with `cutAt`, the time up to which it is complete, and the poll moves the cursor no further than that (#44, ADR-0007). So a backlog of any size drains on its own over several polls, oldest first. The `poll-finished` entry carries `cutAt` when a poll read a cut listing. Warm instances make listings conditional on ETags (#35), so an idle poll costs no rate limit.

## Observability

### Structured log entries (core log group, JSON)

| `event` | Emitted by | Used for |
|---|---|---|
| `run-outcome` | `logRunOutcomes`, on every recorded outcome | `RunOutcomes` metric (by Outcome), failed- and stuck-Run alarms, load reports; for `merged`, `merge-queued` and `base-moved`, `MergeOutcomes` metric (by Repo and Outcome) |
| `poll-finished` | every poll | `PollsFinished` metric, stalled-intake alarm; with `caughtUp: false`, `PollsBehind` metric, intake-behind alarm |
| `queue-age` | every sweep, per Task with Runs queued | `OldestQueuedMinutes`, starved-queue alarm |
| `stranded-ticket` | every sweep, per stranded Ticket (ADR-0017) | `StrandedTickets` metric, stranded-Ticket alarm |
| `write-budget` | every poll and sweep, when admission is on | `GitHubWritesLastHour` (`usedLastHour`) and `GitHubHourlyWriteBudget` metrics, write-budget alarm; also reserved, admitting, new work queued |
| `write-paced` / `write-deferred` / `write-pushback` | the paced writer | Deferred-writes alarm, write-limit research |
| `github-call` | every GitHub request, token mints included | Load reports: writes per Ticket and per minute, rate-limit headers. No bodies, no tokens. |
| `run-failed-after-outcome` | `runFailed`, the sweep | Recovery vs retry after a late failure. `by: runFailed` with `finished: true` is the `FailedRunsRecovered` metric; `finished: false` is `RunsRetriedAfterOutcome`. Both feed the failed-Run alarm. |
| `snapshot-versions-deleted` / `snapshot-versions-delete-failed` | each snapshot build (#45) | Which old Runner image versions were deleted, or why deleting failed (a warning; the build goes on) |

The runner Lambda writes each agentd job's stdout and stderr, with presigned URL queries redacted, to the Runner log group, which nothing alarms on. Step Functions logs every execution's history without step data.

### Alarms (all to one SNS topic)

| Alarm | Fires when | Defined |
|---|---|---|
| FailedRunAlarm | a `failed` outcome, a Run retried because its end failed again, or a Run workflow execution failed, timed out or aborted; less the executions whose Run `runFailed` finished again (ADR-0015) | `operational-alarms.ts` |
| StuckRunAlarm | a `heartbeat-lost` outcome | `operational-alarms.ts` |
| StalledIntakeAlarm | no `poll-finished` for 10 minutes | `operational-alarms.ts` |
| IntakeBehindAlarm | every finished poll for 30 minutes stopped at its claim cap or read a cut listing (#37, #44) | `operational-alarms.ts` |
| StrandedTicketAlarm | a sweep found a Ticket with no Run for 30 minutes after an outcome that called for one (ADR-0017) | `operational-alarms.ts` |
| StarvedQueueAlarm | a queued explore or implement has waited over 60 minutes (ADR-0009) | `operational-alarms.ts` |
| DeferredWritesAlarm | writes deferred in each of three 5-minute periods running (ADR-0011) | `operational-alarms.ts` |
| WriteBudgetAlarm | the last hour's GitHub writes at 90% of the hourly budget or more in each of six 5-minute periods running (ADR-0011) | `operational-alarms.ts` |
| BlockedEgressAlarm | DNS Firewall blocked a query, or Network Firewall blocked a connection | `operational-alarms.ts` |
| Bedrock spend, per inference profile | hourly spend over `BedrockSpendAlarmUsdPerHour` | `bedrock-spend-alarms.ts` |

Load tests over about 50 Tickets on one repo are expected to fire the starved-queue alarm (ADR-0009), and load tests that keep the budget full for half an hour the write-budget alarm.

**How the failed-Run alarm decides (#43).** It adds every source of a failed Run and subtracts the Runs `runFailed` finished again:

    failed outcomes + RunsRetriedAfterOutcome + ExecutionsFailed + ExecutionsTimedOut + ExecutionsAborted − FailedRunsRecovered

A `runFailed` that finishes a Run again still sends the workflow to its `RunFailed` Fail state, so it adds one `ExecutionsFailed` and one `FailedRunsRecovered`, which cancel. Any other failure in the same period still counts. The sweep's recoveries aren't subtracted: they cause no failed execution. A timed-out execution the sweep then recovers still alarms, since a Run that outlived the workflow is worth a look. `ExecutionsFailed` stays in, because it is the only source for a failure the core never saw, such as `runFailed` itself failing. The two land a fraction of a second apart. If they fall on either side of a 5-minute boundary, the alarm fires once for a recovered Run: rare, and a false alarm, not a missed one.

**Why these thresholds.**

- **Write budget: 90% for 30 minutes.** Admission fills the hour up to the budget by design (ADR-0011), so a burst touches 90% and falls back as its writes slide out of the hour. Half an hour at 90% or more means about 90 minutes of writing at the budget's rate: the budget, not the Run cap, sets the pace, and new Tickets wait at admission. A human decides whether to raise `-c githubHourlyWriteBudget` or slow intake. The alarm reads each period's lowest `usedLastHour`, so every poll and sweep in it saw the hour that full. The deferred-writes alarm covers the budget actually running out.
- **Merge race: no alarm.** Base moves per merge is `(merge-queued + base-moved) / merged` from `MergeOutcomes`, per repo. A review that can't merge at once ends `merge-queued`, and the lane merges `main` into the PR and verifies it again; a lane Verify that finds `main` moved again ends `base-moved`. Near 1 means every PR waited its turn once, which is the lane working. The lane handles every base move, and its Run cap escalates a PR that keeps losing (ADR-0010), so there is nothing for a human to do that the Ticket doesn't already ask for. Graph it in the console to compare loads.

## Testing strategy

```mermaid
flowchart TB
    subgraph every ["npm run ci, on every change"]
        core["test/core/*<br/>the real core on fakes:<br/>lifecycle, lane, admission,<br/>retries, crash safety, repeats"]
        contracts["test/contracts/*<br/>shared port contracts on fakes,<br/>stub Runner, local agentd"]
        adapters["test/adapters/*<br/>GitHub App, tokens, pacing,<br/>MicroVM runner, agent script"]
        infra["test/infra/*<br/>CDK synth assertions"]
        boundary["check:core<br/>no imports outside src/core"]
    end
    subgraph optin ["opt-in, against real things"]
        ddbl["Ledger contract on DynamoDB Local / dev table"]
        ghc["GitHub contract on a test repo"]
        dock["Runner contract in Docker"]
        mvm["Runner contract on real MicroVMs<br/>+ egress and IAM checks"]
    end
    subgraph scale ["scale evidence"]
        sim["scripts/sim: the real core<br/>in discrete-event simulation"]
        load["scripts/load: live load tests<br/>a1–a5, b1–b3"]
    end
    core --> sim
    contracts --> ddbl & ghc & dock & mvm
    sim --> load
```

How to run each suite is in `README.md`. The results, and what they changed in the design, are in `docs/research/findings.md` and the `load-test-*.md` and `*-results.md` files beside it.

## Operating the factory

- **Deploy**: a human runs `npx cdk deploy SoftwareFactory` with the `TargetRepo` and `AdminRoleArn` parameters. Agents never deploy (see `docs/agents/working-agreements.md` for this repo's standing exception). Deploys that change `runner/image` rebuild every Runner snapshot on the next snapshot tick.
- **Runner image versions**: every snapshot build adds a version of the repo's MicroVM image, and before #45 nothing deleted them (88 GB after six days of load tests). After each build the core deletes, at most 20 at a time, versions no Run can be using: older than the latest active version, not among the newest 3, and replaced by a newer successful version at least the Run workflow's timeout ago (a newer version is presumed to have taken over by the end of its 2-hour build timeout, or its last update if later). Failed versions past the newest 3 go too. A busy repo keeps about a dozen. The code artifacts behind them expire from S3 after 7 days.
- **Register a repo**: add it to `src/config/target-repos.ts` (Autonomous, models, share, human-merge rule, required independent checks), install the GitHub App on it, add a passing `.factory/check.sh` on `main`, and redeploy. To require an independent check, follow the rollout in ADR-0019: the workflow first, then the registry entry, then branch protection.
- **Bring back an escalated Ticket**: apply `agent:implement` or `agent:explore`. That resets its Run counts.
- **Raise limits for a load test**: `-c maxConcurrentRuns=N`, `-c githubHourlyWriteBudget=N`, `-c agent=load-stub`. Redeploy without them afterwards.
- **A stuck poll cursor** needs a human to fix the cause or move the `POLL/CURSOR` item. The stalled-intake alarm fires when polls fail, for example on one poison event, or if GitHub refuses the deep `page=N` reads of `/issues/events` that a backlog needs. The intake-behind alarm fires when polls finish but stay behind for 30 minutes. A backlog draining (`cutAt` set, `next` moving each poll) clears it on its own. If `next` doesn't advance, the cut is stuck: more than 1,000 issues or comments filed before the cursor were updated after it, or hundreds of issue events share one second (ADR-0007).
