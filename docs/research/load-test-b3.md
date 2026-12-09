# Load test b3

phase B with conflicts: real agents, cap 10, merge lane with conflict parking (ADR-0010).

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T20:27:40Z to 2026-12-08T22:14:40.808Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other | Never started |
| --- | --- | --- | --- | --- | --- |
| 24 | 23 | 0 | 0 | 1 | 0 |

Filed to merged: 8.1 min / 13.7 min / 18.3 min.
First Ticket filed to last merge: 19.7 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 24 | failed 1, pr-opened 23 | 68 s / 169 s / 178 s | 23 s / 25 s / 25 s | 0.6 min / 1.1 min / 1.2 min |
| review | 27 | merged 3, merge-queued 23, changes-requested 1 | 2 s / 8 s / 19 s | 23 s / 23 s / 24 s | 0.5 min / 0.6 min / 0.6 min |
| rework | 4 | pr-updated 4 | 2 s / 2 s / 2 s | 23 s / 23 s / 23 s | 0.6 min / 0.6 min / 0.6 min |
| verify | 47 | verify-passed 27, merged 20 | 3 s / 14 s / 26 s | 18 s / 20 s / 22 s | 0.0 min / 0.1 min / 0.1 min |

## Concurrency

Peak Runs holding a slot: 10 (cap 10). Peak Runs waiting for one: 16.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | 4.4 / 7 |

First PR ready to merge to last merge: 16.6 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 1 | 0 | 0 | 0 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2137 | 241 | 10.0 | 232 | 36 | 0 | 0 | 4218 |

A merge conflict (409) or a not-found (404) is an answer the factory expects, so it is counted apart from errors.

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) | Expected answers (409 conflict, 404 not found) |
| --- | --- | --- | --- | --- |
| mintToken | 763 | 0 | 0 | 0 |
| listActivity | 315 | 0 | 0 | 0 |
| findInstallation | 218 | 0 | 0 | 0 |
| fetchSeed | 206 | 0 | 0 | 0 |
| changedFiles | 97 | 0 | 0 | 0 |
| pushBundle | 84 | 27 | 0 | 0 |
| readTicket | 55 | 0 | 0 | 0 |
| findPullRequest | 52 | 0 | 0 | 0 |
| compareCommits | 50 | 0 | 0 | 0 |
| readFile | 47 | 0 | 0 | 0 |
| postCheckRun | 47 | 47 | 0 | 0 |
| commentOnTicket | 46 | 46 | 0 | 0 |
| markPullRequestReady | 46 | 23 | 0 | 0 |
| postPullRequestReview | 27 | 27 | 0 | 0 |
| mergeBaseIntoBranch | 25 | 25 | 0 | 5 |
| openPullRequest | 23 | 23 | 0 | 0 |
| fastForwardBranch | 23 | 23 | 0 | 0 |
| mainTip | 11 | 0 | 0 | 0 |
| hasWriteAccess | 2 | 0 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 1 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 102 |
| Bedrock Invocations (us.anthropic.claude-opus-4-7) | 35 |
| Bedrock Invocations (9lyv8micr3xk) | 139 |
| Bedrock Invocations (zadejry0pgd4) | 152 |
| Bedrock Invocations (fx3ixfmbdnpl) | 30 |
| Bedrock Invocations (us.anthropic.claude-opus-5-5) | 396 |
| Bedrock Invocations (us.anthropic.claude-sonnet-5-5) | 132 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-4-7) | 70 |
| Bedrock InputTokenCount (fx3ixfmbdnpl) | 60 |
| Bedrock InputTokenCount (zadejry0pgd4) | 304 |
| Bedrock InputTokenCount (9lyv8micr3xk) | 278 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-5-5) | 792 |
| Bedrock InputTokenCount (us.anthropic.claude-sonnet-5-5) | 264 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-4-7) | 47296 |
| Bedrock OutputTokenCount (fx3ixfmbdnpl) | 8695 |
| Bedrock OutputTokenCount (zadejry0pgd4) | 36324 |
| Bedrock OutputTokenCount (9lyv8micr3xk) | 18174 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-5-5) | 101108 |
| Bedrock OutputTokenCount (us.anthropic.claude-sonnet-5-5) | 18703 |

