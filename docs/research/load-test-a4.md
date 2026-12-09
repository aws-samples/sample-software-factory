# Load test a4

#29: stub agent, cap 20, write budget 3000, looking for GitHub's real hourly write limit.

Target repo `rddefauw/cohort-005-project`, from 2026-12-08T23:00:23Z to 2026-12-09T01:34:59.079Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other | Never started |
| --- | --- | --- | --- | --- | --- |
| 300 | 299 | 0 | 0 | 1 | 0 |

Filed to merged: 72.5 min / 115.2 min / 125.4 min.
First Ticket filed to last merge: 143.4 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 300 | pr-opened 300 | 219 s / 413 s / 537 s | 8 s / 8 s / 12 s | 0.7 min / 0.7 min / 0.8 min |
| review | 299 | merged 1, merge-queued 298 | 1 s / 4 s / 9 s | 7 s / 7 s / 8 s | 0.2 min / 0.3 min / 0.3 min |
| verify | 597 | verify-passed 299, merged 298 | 2 s / 7 s / 17 s | 18 s / 20 s / 22 s | 0.1 min / 0.2 min / 1.0 min |

## Concurrency

Peak Runs holding a slot: 20 (cap 20). Peak Runs waiting for one: 97.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | 4.0 / 4 |

First PR ready to merge to last merge: 142.3 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused |
| --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10636 | 2992 | 10.0 | 306 | 62 | 0 | 0 | 1262 |

Peak writes / 60 min: 1,998, from 2026-12-08T23:02:52Z to 2026-12-09T00:02:52Z (the most writes in any sliding hour, counted exactly over the `github-call` entries by a one-off Logs Insights query after teardown; the factory's own count, the most `usedLastHour` its `write-budget` entries saw, was 1,957).

A merge conflict (409) or a not-found (404) is an answer the factory expects, so it is counted apart from errors.

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) | Expected answers (409 conflict, 404 not found) |
| --- | --- | --- | --- | --- |
| fetchSeed | 2402 | 0 | 0 | 0 |
| changedFiles | 1194 | 0 | 0 | 0 |
| pushBundle | 903 | 301 | 0 | 0 |
| readTicket | 599 | 0 | 0 | 0 |
| findPullRequest | 599 | 0 | 0 | 0 |
| commentOnTicket | 599 | 599 | 0 | 0 |
| markPullRequestReady | 598 | 299 | 0 | 0 |
| readFile | 597 | 0 | 0 | 0 |
| postCheckRun | 597 | 597 | 0 | 0 |
| compareCommits | 597 | 0 | 0 | 0 |
| listActivity | 491 | 0 | 0 | 0 |
| openPullRequest | 300 | 300 | 0 | 0 |
| postPullRequestReview | 299 | 299 | 0 | 0 |
| fastForwardBranch | 299 | 299 | 0 | 0 |
| mergeBaseIntoBranch | 298 | 298 | 0 | 0 |
| mintToken | 207 | 0 | 0 | 0 |
| findInstallation | 23 | 0 | 0 | 0 |
| hasWriteAccess | 19 | 0 | 0 | 0 |
| mainTip | 15 | 0 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 1 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 1196 |
| Bedrock Invocations (us.anthropic.claude-opus-4-7) | 2 |
| Bedrock InputTokenCount (us.anthropic.claude-opus-4-7) | 7 |
| Bedrock OutputTokenCount (us.anthropic.claude-opus-4-7) | 3162 |

