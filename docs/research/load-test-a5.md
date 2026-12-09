# Load test a5

regression for #34 and ADR-0016 under contention: stub agent, cap 20, write budget 3000.

Target repo `rddefauw/cohort-005-project`, from 2026-12-09T03:40:39Z to 2026-12-09T04:37:30.040Z.

## Tickets

| Filed | Merged | Ready for review | Escalated | Other | Never started |
| --- | --- | --- | --- | --- | --- |
| 100 | 100 | 0 | 0 | 0 | 0 |

Filed to merged: 24.6 min / 38.5 min / 42.1 min.
First Ticket filed to last merge: 48.4 min.

## Runs by Task

Queue wait is claim to slot. Runner start is slot to the Runner's first heartbeat. Work is that heartbeat to the outcome.

| Task | Runs | Outcomes | Queue wait p50 / p90 / max | Runner start p50 / p90 / max | Work p50 / p90 / max |
| --- | --- | --- | --- | --- | --- |
| implement | 100 | pr-opened 100 | 51 s / 123 s / 151 s | 8 s / 9 s / 14 s | 0.7 min / 0.8 min / 0.8 min |
| review | 100 | merged 1, merge-queued 99 | 2 s / 3 s / 6 s | 7 s / 7 s / 8 s | 0.2 min / 0.3 min / 0.3 min |
| verify | 199 | verify-passed 100, merged 99 | 2 s / 3 s / 18 s | 18 s / 20 s / 22 s | 0.1 min / 0.2 min / 0.9 min |

## Concurrency

Peak Runs holding a slot: 20 (cap 20). Peak Runs waiting for one: 33.

## Merge churn

| base-moved outcomes | Tickets hit | Runs after a base move | Run-minutes after a base move | Runs per merged Ticket (mean / max) |
| --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0.0 | 4.0 / 4 |

First PR ready to merge to last merge: 46.2 min.

## Failures, reclaims and Escalations

| failed | heartbeat-lost | stale | escalated | push-refused | merge-refused | failed after outcome |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0 | 0 | 0 | 0 | 0 | 0 |

## GitHub requests

Every request the factory made in the window, polls included, so per-Ticket figures are totals divided by Tickets filed. Peak writes / 60 min is the most writes in any sliding hour, GitHub's limit's period (ADR-0011), and when that hour began. The factory's own count is the most `usedLastHour` its `write-budget` entries saw, at each poll and sweep.

| Requests | Writes | Writes per Ticket | Peak requests / min | Peak writes / min | Peak writes / 60 min | Peak writes / 60 min, factory's own count | 403 or 429 | retry-after seen (max s) | Lowest rate-limit remaining |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 3645 | 998 | 10.0 | 318 | 62 | 998 from 2026-12-09T03:43:55.106Z | 998 | 0 | 0 | 3323 |

A merge conflict (409) or a not-found (404) is an answer the factory expects, so it is counted apart from errors.

| Step | Requests | Writes | Errors (4xx/5xx, or git failures) | Expected answers (409 conflict, 404 not found) | Not modified (304) |
| --- | --- | --- | --- | --- | --- |
| fetchSeed | 802 | 0 | 0 | 0 | 0 |
| changedFiles | 398 | 0 | 0 | 0 | 0 |
| pushBundle | 300 | 100 | 0 | 0 | 0 |
| readTicket | 200 | 0 | 0 | 0 | 0 |
| commentOnTicket | 200 | 200 | 0 | 0 | 0 |
| markPullRequestReady | 200 | 100 | 0 | 0 | 0 |
| findPullRequest | 199 | 0 | 0 | 0 | 0 |
| readFile | 199 | 0 | 0 | 0 | 0 |
| postCheckRun | 199 | 199 | 0 | 0 | 0 |
| compareCommits | 199 | 0 | 0 | 0 | 0 |
| listActivity | 167 | 0 | 0 | 0 | 21 |
| mintToken | 151 | 0 | 0 | 0 | 0 |
| openPullRequest | 100 | 100 | 0 | 0 | 0 |
| postPullRequestReview | 100 | 100 | 0 | 0 | 0 |
| fastForwardBranch | 100 | 100 | 0 | 0 | 0 |
| mergeBaseIntoBranch | 99 | 99 | 0 | 0 | 0 |
| findInstallation | 20 | 0 | 0 | 0 | 0 |
| hasWriteAccess | 7 | 0 | 0 | 0 | 0 |
| mainTip | 5 | 0 | 0 | 0 | 0 |

## CloudWatch metrics (sums over the window)

| Metric | Sum |
| --- | --- |
| Run workflow ExecutionsFailed | 0 |
| Run workflow ExecutionsTimedOut | 0 |
| Run workflow ExecutionThrottled | 0 |
| Run workflow ExecutionsStarted | 399 |

