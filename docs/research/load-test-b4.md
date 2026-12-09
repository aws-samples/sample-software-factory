# Load test b4

phase B with conflicts, after #36–#38: real agents, cap 10, merge lane, budget 450.

Target repo `rddefauw/cohort-005-project`, from 2026-12-09T16:34:19Z to 2026-12-09T17:02:26.448Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other | Never started |
| --- | --- | --- | --- | --- | --- |
| 24 | 24 | 0 | 0 | 0 | 0 |

Filed to merged: 8.3 min / 14.2 min / 19.3 min.
First Ticket filed to last merge: 20.6 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 24 | pr-opened 24 | 102 s / 189 s / 237 s | 23 s / 25 s / 26 s | 0.7 min / 1.2 min / 1.8 min |
| review | 27 | merged 4, merge-queued 23 | 3 s / 13 s / 28 s | 23 s / 23 s / 24 s | 0.5 min / 0.6 min / 1.1 min |
| rework | 3 | pr-updated 3 | 2 s / 2 s / 2 s | 23 s / 23 s / 23 s | 0.6 min / 0.6 min / 0.6 min |
| verify | 47 | verify-passed 27, merged 20 | 2 s / 11 s / 37 s | 18 s / 21 s / 23 s | 0.1 min / 0.1 min / 0.1 min |

## Concurrency

Peak Runs holding a slot: 10 (cap 10). Peak Runs waiting for one: 16.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | 4.2 / 6 |

First PR ready to merge to last merge: 17.1 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused | failed after outcome |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0 | 0 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed. Peak writes / 60 min is the most writes in any sliding hour, GitHub's limit's period (ADR-0011), and when that hour began. The factory's own count is the most `usedLastHour` its `write-budget` entries saw, at each poll and sweep.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | Peak writes / 60 min | Peak writes / 60 min, factory's own count | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 991 | 246 | 10.3 | 158 | 40 | 246 from 2026-12-09T16:37:43.233Z | 246 | 0 | 0 | 4419 |

A merge conflict (409) or a not-found (404) is an answer the factory expects, so it is counted apart from errors.

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) | Expected answers (409 conflict, 404 not found) | Not modified (304) |
| --- | --- | --- | --- | --- | --- |
| fetchSeed | 204 | 0 | 0 | 0 | 0 |
| changedFiles | 98 | 0 | 0 | 0 | 0 |
| listActivity | 84 | 0 | 0 | 0 | 32 |
| pushBundle | 84 | 27 | 0 | 0 | 0 |
| mintToken | 62 | 0 | 0 | 0 | 0 |
| readTicket | 54 | 0 | 0 | 0 | 0 |
| findPullRequest | 52 | 0 | 0 | 0 | 0 |
| compareCommits | 49 | 0 | 0 | 0 | 0 |
| commentOnTicket | 48 | 48 | 0 | 0 | 0 |
| markPullRequestReady | 48 | 24 | 0 | 0 | 0 |
| readFile | 47 | 0 | 0 | 0 | 0 |
| postCheckRun | 47 | 47 | 0 | 0 | 0 |
| postPullRequestReview | 27 | 27 | 0 | 0 | 0 |
| mergeBaseIntoBranch | 25 | 25 | 0 | 5 | 0 |
| openPullRequest | 24 | 24 | 0 | 0 | 0 |
| fastForwardBranch | 24 | 24 | 0 | 0 | 0 |
| findInstallation | 8 | 0 | 0 | 0 | 0 |
| hasWriteAccess | 3 | 0 | 0 | 0 | 0 |
| mainTip | 3 | 0 | 0 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 0 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 101 |
| Bedrock Invocations (zadejry0pgd4) | 164 |
| Bedrock Invocations (9lyv8micr3xk) | 136 |
| Bedrock Invocations (us.anthropic.claude-opus-4-7) | 22 |
| Bedrock Invocations (fx3ixfmbdnpl) | 21 |
| Bedrock InputTokenCount (zadejry0pgd4) | 328 |
| Bedrock InputTokenCount (9lyv8micr3xk) | 272 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-4-7) | 47 |
| Bedrock InputTokenCount (fx3ixfmbdnpl) | 42 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-4-7) | 50877 |
| Bedrock OutputTokenCount (zadejry0pgd4) | 33304 |
| Bedrock OutputTokenCount (9lyv8micr3xk) | 17834 |
| Bedrock OutputTokenCount (fx3ixfmbdnpl) | 3444 |

