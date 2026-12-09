# Load test b1

phase B: real agents, cap 10, Autonomous.

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T14:46:30Z to 2026-12-08T15:42:41.027Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other |
| --- | --- | --- | --- | --- |
| 24 | 3 | 0 | 21 | 0 |

Filed to merged: 26.6 min / 37.3 min / 37.3 min.
First Ticket filed to last merge: 38.3 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 24 | pr-opened 24 | 119 s / 240 s / 268 s | 3 s / 3 s / 5 s | 2.6 min / 2.7 min / 3.2 min |
| review | 69 | base-moved 66, merged 3 | 148 s / 183 s / 221 s | 3 s / 3 s / 3 s | 2.1 min / 2.6 min / 2.6 min |
| rework | 66 | pr-updated 66 | 160 s / 217 s / 243 s | 3 s / 3 s / 5 s | 2.6 min / 2.6 min / 2.6 min |
| verify | 90 | verify-passed 69, escalated 21 | 157 s / 192 s / 253 s | 3 s / 4 s / 4 s | 1.5 min / 1.6 min / 1.6 min |

## Concurrency

Peak Runs holding a slot: 10 (cap 10). Peak Runs waiting for one: 15.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 66 | 23 | 177 | 741.9 | 6.0 / 9 |

First PR ready to merge to last merge: 26.2 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 21 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1850 | 327 | 13.6 | 99 | 24 | 0 | 0 | 4398 |

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) |
| --- | --- | --- | --- |
| fetchSeed | 458 | 0 | 0 |
| pushBundle | 336 | 90 | 0 |
| listActivity | 165 | 0 | 0 |
| readTicket | 159 | 0 | 0 |
| changedFiles | 138 | 0 | 0 |
| hasWriteAccess | 120 | 0 | 0 |
| findPullRequest | 90 | 0 | 0 |
| readFile | 69 | 0 | 0 |
| postCheckRun | 69 | 69 | 0 |
| postPullRequestReview | 69 | 69 | 0 |
| compareCommits | 69 | 0 | 0 |
| commentOnTicket | 48 | 48 | 0 |
| openPullRequest | 24 | 24 | 0 |
| labelTicket | 21 | 21 | 0 |
| mainTip | 6 | 0 | 0 |
| markPullRequestReady | 6 | 3 | 0 |
| fastForwardBranch | 3 | 3 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 0 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 228 |
| Bedrock Invocations (9lyv8micr3xk) | 352 |
| Bedrock Invocations (zadejry0pgd4) | 142 |
| Bedrock Invocations (fx3ixfmbdnpl) | 314 |
| Bedrock InputTokenCount (9lyv8micr3xk) | 704 |
| Bedrock InputTokenCount (zadejry0pgd4) | 284 |
| Bedrock InputTokenCount (fx3ixfmbdnpl) | 628 |
| Bedrock OutputTokenCount (9lyv8micr3xk) | 46682 |
| Bedrock OutputTokenCount (zadejry0pgd4) | 33619 |
| Bedrock OutputTokenCount (fx3ixfmbdnpl) | 27768 |

