# Load test b2

phase B rerun: real agents, cap 10, Autonomous, merge lane (ADR-0008).

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T18:03:40Z to 2026-12-08T19:19:09.616Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other | Never started |
| --- | --- | --- | --- | --- | --- |
| 24 | 23 | 0 | 1 | 0 | 0 |

Filed to merged: 34.5 min / 49.9 min / 65.3 min.
First Ticket filed to last merge: 66.7 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 24 | pr-opened 24 | 150 s / 302 s / 305 s | 3 s / 3 s / 5 s | 2.7 min / 3.2 min / 3.2 min |
| review | 29 | merged 3, merge-queued 26 | 157 s / 216 s / 224 s | 3 s / 3 s / 3 s | 2.6 min / 2.7 min / 3.2 min |
| rework | 6 | pr-updated 6 | 2 s / 2 s / 2 s | 3 s / 3 s / 3 s | 3.1 min / 3.1 min / 3.1 min |
| verify | 50 | verify-passed 29, merged 20, escalated 1 | 3 s / 189 s / 256 s | 4 s / 4 s / 6 s | 1.6 min / 1.6 min / 1.6 min |

## Concurrency

Peak Runs holding a slot: 10 (cap 10). Peak Runs waiting for one: 15.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | 4.3 / 9 |

First PR ready to merge to last merge: 55.2 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 1 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1249 | 253 | 10.5 | 98 | 27 | 0 | 0 | 4178 |

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) |
| --- | --- | --- | --- |
| listActivity | 223 | 0 | 1 |
| fetchSeed | 220 | 0 | 0 |
| hasWriteAccess | 144 | 0 | 0 |
| changedFiles | 98 | 0 | 0 |
| pushBundle | 96 | 30 | 0 |
| readTicket | 59 | 0 | 0 |
| findPullRequest | 56 | 0 | 0 |
| compareCommits | 51 | 0 | 0 |
| readFile | 49 | 0 | 0 |
| postCheckRun | 49 | 49 | 0 |
| commentOnTicket | 48 | 48 | 0 |
| markPullRequestReady | 46 | 23 | 0 |
| postPullRequestReview | 29 | 29 | 0 |
| mergeBaseIntoBranch | 26 | 26 | 6 |
| openPullRequest | 24 | 24 | 0 |
| fastForwardBranch | 23 | 23 | 0 |
| mainTip | 7 | 0 | 0 |
| labelTicket | 1 | 1 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 0 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 108 |
| Bedrock Invocations (us.anthropic.claude-opus-4-7) | 35 |
| Bedrock Invocations (zadejry0pgd4) | 156 |
| Bedrock Invocations (9lyv8micr3xk) | 145 |
| Bedrock Invocations (fx3ixfmbdnpl) | 47 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-4-7) | 110 |
| Bedrock InputTokenCount (9lyv8micr3xk) | 290 |
| Bedrock InputTokenCount (zadejry0pgd4) | 312 |
| Bedrock InputTokenCount (fx3ixfmbdnpl) | 94 |
| Bedrock OutputTokenCount (zadejry0pgd4) | 37588 |
| Bedrock OutputTokenCount (9lyv8micr3xk) | 17593 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-4-7) | 39328 |
| Bedrock OutputTokenCount (fx3ixfmbdnpl) | 12133 |

