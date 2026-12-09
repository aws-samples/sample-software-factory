# Load test a3

phase A rerun: stub agent, cap 10, merge lane + stage order + one-check Runner phases + write-access dedupe.

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T19:21:51Z to 2026-12-08T20:16:55.933Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other | Never started |
| --- | --- | --- | --- | --- | --- |
| 100 | 100 | 0 | 0 | 0 | 0 |

Filed to merged: 21.7 min / 37.8 min / 41.8 min.
First Ticket filed to last merge: 47.9 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 100 | pr-opened 100 | 43 s / 89 s / 130 s | 8 s / 9 s / 13 s | 0.1 min / 0.1 min / 0.2 min |
| review | 100 | merge-queued 99, merged 1 | 1 s / 4 s / 7 s | 7 s / 8 s / 10 s | 0.0 min / 0.0 min / 0.1 min |
| verify | 200 | verify-passed 100, merged 99, failed 1 | 3 s / 7 s / 15 s | 18 s / 19 s / 22 s | 0.0 min / 0.1 min / 0.1 min |

## Concurrency

Peak Runs holding a slot: 10 (cap 10). Peak Runs waiting for one: 29.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | 4.0 / 5 |

First PR ready to merge to last merge: 46.2 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0 | 0 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 3477 | 998 | 10.0 | 284 | 78 | 0 | 0 | 2761 |

A merge conflict (409) or a not-found (404) is an answer the factory expects, so it is counted apart from errors.

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) | Expected answers (409 conflict, 404 not found) |
| --- | --- | --- | --- | --- |
| fetchSeed | 802 | 0 | 0 | 0 |
| changedFiles | 399 | 0 | 0 | 0 |
| pushBundle | 300 | 100 | 0 | 0 |
| readTicket | 200 | 0 | 0 | 0 |
| findPullRequest | 200 | 0 | 0 | 0 |
| commentOnTicket | 200 | 200 | 0 | 0 |
| readFile | 200 | 0 | 0 | 0 |
| compareCommits | 200 | 0 | 0 | 0 |
| markPullRequestReady | 200 | 100 | 0 | 0 |
| postCheckRun | 199 | 199 | 0 | 0 |
| listActivity | 166 | 0 | 0 | 0 |
| openPullRequest | 100 | 100 | 0 | 0 |
| postPullRequestReview | 100 | 100 | 0 | 0 |
| fastForwardBranch | 100 | 100 | 0 | 0 |
| mergeBaseIntoBranch | 99 | 99 | 0 | 0 |
| hasWriteAccess | 7 | 0 | 0 | 0 |
| mainTip | 5 | 0 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 1 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 400 |
| Bedrock Invocations (us.anthropic.claude-opus-4-7) | 45 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-4-7) | 103 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-4-7) | 95548 |

