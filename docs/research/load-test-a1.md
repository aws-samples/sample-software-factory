# Load test a1

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T04:05:33Z to 2026-12-08T04:38:41.333Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other |
| --- | --- | --- | --- | --- |
| 10 | 3 | 0 | 7 | 0 |

Filed to merged: 12.4 min / 18.4 min / 18.4 min.
First Ticket filed to last merge: 18.8 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 10 | pr-opened 10 | 9 s / 18 s / 21 s | 3 s / 3 s / 4 s | 2.1 min / 2.1 min / 2.2 min |
| review | 27 | merged 3, base-moved 24 | 0 s / 0 s / 0 s | 3 s / 3 s / 3 s | 2.1 min / 2.1 min / 2.1 min |
| rework | 24 | pr-updated 24 | 0 s / 0 s / 0 s | 3 s / 3 s / 3 s | 2.1 min / 2.1 min / 2.1 min |
| verify | 34 | verify-passed 27, escalated 7 | 0 s / 0 s / 0 s | 3 s / 3 s / 4 s | 1.5 min / 1.5 min / 1.6 min |

## Concurrency

Peak Runs holding a slot: 10. Peak Runs waiting for one: 9.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 24 | 9 | 65 | 114.7 | 6.0 / 9 |

First PR ready to merge to last merge: 12.8 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 7 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 754 | 132 | 13.2 | 84 | 21 | 0 | 0 | 4538 |

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) |
| --- | --- | --- | --- |
| fetchSeed | 176 | 0 | 0 |
| pushBundle | 126 | 34 | 0 |
| listActivity | 93 | 0 | 0 |
| readTicket | 61 | 0 | 0 |
| changedFiles | 54 | 0 | 0 |
| hasWriteAccess | 50 | 0 | 0 |
| findPullRequest | 34 | 0 | 0 |
| compareCommits | 28 | 0 | 0 |
| readFile | 27 | 0 | 0 |
| postCheckRun | 27 | 27 | 0 |
| postPullRequestReview | 27 | 27 | 0 |
| commentOnTicket | 20 | 20 | 0 |
| openPullRequest | 10 | 10 | 0 |
| markPullRequestReady | 7 | 3 | 0 |
| labelTicket | 7 | 7 | 0 |
| fastForwardBranch | 4 | 4 | 1 |
| mainTip | 3 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 0 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 88 |

