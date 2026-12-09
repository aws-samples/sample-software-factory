# Load test a2

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T04:39:00Z to 2026-12-08T06:03:06.690Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other |
| --- | --- | --- | --- | --- |
| 100 | 0 | 100 | 0 | 0 |

Filed to merged: n/a.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 100 | pr-opened 100 | 162 s / 614 s / 744 s | 3 s / 3 s / 7 s | 2.1 min / 2.1 min / 2.2 min |
| review | 100 | ready-for-review 100 | 354 s / 770 s / 812 s | 3 s / 3 s / 3 s | 2.1 min / 2.1 min / 2.1 min |
| verify | 100 | verify-passed 100 | 255 s / 716 s / 807 s | 3 s / 3 s / 3 s | 1.5 min / 1.5 min / 1.6 min |

## Concurrency

Peak Runs holding a slot: 10. Peak Runs waiting for one: 61.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | n/a |

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2825 | 700 | 7.0 | 171 | 30 | 0 | 0 | 3828 |

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) |
| --- | --- | --- | --- |
| fetchSeed | 602 | 0 | 0 |
| hasWriteAccess | 358 | 0 | 0 |
| pushBundle | 300 | 100 | 0 |
| listActivity | 256 | 0 | 0 |
| readTicket | 200 | 0 | 0 |
| commentOnTicket | 200 | 200 | 0 |
| changedFiles | 200 | 0 | 0 |
| markPullRequestReady | 200 | 100 | 0 |
| findPullRequest | 100 | 0 | 0 |
| openPullRequest | 100 | 100 | 0 |
| readFile | 100 | 0 | 0 |
| postCheckRun | 100 | 100 | 0 |
| postPullRequestReview | 100 | 100 | 0 |
| mainTip | 9 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 0 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 300 |
| Bedrock Invocations (us.anthropic.claude-opus-4-7) | 6 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-4-7) | 26 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-4-7) | 11752 |

