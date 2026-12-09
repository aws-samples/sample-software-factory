# What polling costs, and how many repos one installation can serve

Studied 2026-12-08, from the code on `main` (868044f), load tests a3 and a4, the parked branch `issue-28-webhooks`, and GitHub's public docs. Input to a decision for the owner; no ADR. Every number is marked **measured** (a load report), **code** (read from the source), **docs** (GitHub, with a link) or **estimate** (my arithmetic on those).

## The answer

- **Polling costs 180 REST requests an hour per Target repo, idle or busy.** That is 3 listings a minute, and almost all of it is fixed. Load adds only about 6%: 3.0 listing requests per poll in a3 and 3.2 in a4, on one repo (measured).
- **The Tickets cost more than the polling.** A merged Ticket takes about 22 REST requests outside polling, writes included, in both a3 and a4 (measured). At the default write budget of 45 Tickets an hour, that is about 1,000 requests an hour.
- **Today one installation serves about 30 idle repos, or about 23 with Tickets flowing at the default budget.** At a4's pace, about 150 Tickets an hour with the budget raised, the Tickets alone take about 3,300 of the 5,000, and polling has room for only about 9 repos (estimate). GitHub adds 50 requests an hour per repo past 20 (docs), but each repo costs 180, so the extra never catches up.
- **The cheapest real fix is conditional polling.** That means stable listing URLs with ETags. GitHub says a 304 doesn't count against the primary limit (docs), so an idle repo would cost nothing. The limit would then cap the repos with Tickets in flight, still about 23, and not the repos registered. It's a small change to `listActivity`. One fact must be checked first, with a single request: whether a 304 with an installation token leaves `x-ratelimit-used` unchanged.
- **Webhooks (#28) remove the repo ceiling.** With a 15-minute reconciling poll, polling costs 12 requests an hour per repo (code, on the branch). The installation's 50-per-repo extra outgrows that, so repos stop being the limit up to GitHub's 12,500 cap, and the write budget binds instead. The cost is a public endpoint, and the branch is 23 commits behind `main`, with 3 files in conflict.
- **Update (2026-12-09): conditional polling is built (#35) and verified live.** 42 idle 304s in a row left `x-ratelimit-used` unchanged (§5). Idle repos are free now, so the ceiling is about 23 *busy* repos per installation at the default budget.
- **Recommendation: don't unpark #28 for cost alone yet.** Build conditional polling first. It covers a factory with up to about 23 busy repos per installation, and a few hundred quiet ones, at today's write budget. Unpark #28 if the 304 check fails, if the write budget goes up toward a4's pace (then conditional polling holds only about 9 busy repos), or if intake under a minute starts to matter.

## 1. What a poll costs

The PollSchedule invokes the core's `poll()` every minute (`infra/factory-stack.ts`, `rate(Duration.minutes(1))`). `poll()` calls `listActivity(from)` once, then `hasWriteAccess` once per new Trigger per repo and person (`src/core/factory-core.ts`). `listActivity` loops over every Target repo, one after another, and reads three listings, 100 per page, at most 10 pages each (`src/adapters/github-app/github-app-adapter.ts`):

| Listing | What it finds | Paging | URL stable from poll to poll? |
| --- | --- | --- | --- |
| `GET /issues?state=all&sort=created&direction=desc&since=<from>` | Tickets opened | All pages. `since` filters on *updated* time, so issues and PRs the factory itself touched fill it too | No: `since` moves every poll |
| `GET /issues/events` | Task labels applied | Newest first, stops at the first page that reaches past the window | Yes |
| `GET /issues/comments?sort=created&direction=asc&since=<from>` | comments on Tickets and PRs | All pages | No |
| `GET /pulls/<n>`, per PR with a conversation comment in the window | the PR's branch, so forks are dropped | per PR per poll | n/a |

The window is the poll cursor (ADR-0007): each poll reads from 5 minutes before the last one started, so it covers about 6 minutes, and every event is read in about 6 polls.

**Fixed per poll:** 3 requests per repo, or 180 an hour (code). **Per event:** one more page per 100 items in a listing's window, one `/pulls/<n>` per human PR comment per poll that sees it (about 6 for each comment, because of the overlap), and one `hasWriteAccess` per new Trigger's repo and person per poll.

**Measured, one repo:**

| | a3 (100 Tickets, cap 10) | a4 (300 Tickets, cap 20) |
| --- | --- | --- |
| Window | 55.1 min | 154.6 min |
| `listActivity` requests | 166 | 491 |
| Per poll (one a minute) | 3.0 | 3.2 |
| `hasWriteAccess` | 7 (0.07 per Ticket) | 19 (0.06 per Ticket) |
| Other REST requests per Ticket (all steps except `listActivity`, `hasWriteAccess`, git's `fetchSeed` and `pushBundle`, and token mints) | 2,202 / 100 = **22.0** | 6,591 / 300 = **22.0** |
| Lowest `x-ratelimit-remaining` | 2,761 | 1,262 |

So the per-event cost of polling is small: a4's burst added about 0.2 requests per poll. `readTicket` (2 per Ticket) and `findPullRequest` (2 per Ticket) aren't polling. They are made when a Run starts and when it finishes, and webhooks wouldn't remove them. Neither would any other intake. Git fetch and push go over git's HTTPS transport, not the REST API. a4's lowest remaining, 1,262 of 5,000 (3,738 used in one window), is consistent with REST alone at a4's pace, about 150 merges an hour × 22 + 180. If git counted too, that hour would have gone over 5,000. That is an inference: the docs don't say.

Token mints don't come out of the installation's REST budget. They authenticate as the App (ADR-0013). The listing's token is cached per repo for about 55 minutes per warm Lambda instance, so N repos cost about N mints an hour per instance. The docs set no limit on installation-token creation, only "2,000 OAuth access token requests per hour" for Apps ([REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)), and don't say whether installation tokens count against it (as ADR-0013 notes). At 100 repos and a few warm instances, that is a few hundred an hour, so it doesn't bind first.

## 2. How GitHub's limits bind as repos grow

All from [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) and [GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api), unless noted.

| Limit | Value | Scope | Binds polling at |
| --- | --- | --- | --- |
| **REST primary, per installation** | 5,000 an hour. "Installations that have more than 20 repositories receive another 50 requests per hour for each repository", and the same per user for organizations with more than 20 users. "Cannot increase beyond 12,500". On a GitHub Enterprise Cloud organization, a flat 15,000 | Per installation, so per GitHub account or organization the App is installed on | **This is the one that binds** (table below) |
| GraphQL primary | 5,000 points an hour, plus 50 per repo and per user "beyond 20", up to 12,500. 10,000 on Enterprise Cloud. A query costs the connections it could return divided by 100, at least 1 | Per installation, a separate bucket from REST's ([rate_limit](https://docs.github.com/en/rest/rate-limit/rate-limit)) | Not used by polling today |
| Search | "up to 30 requests per minute for all search endpoints", a separate `search` bucket ([search](https://docs.github.com/en/rest/search/search), [rate_limit](https://docs.github.com/en/rest/rate-limit/rate-limit)) | Not stated | Not used |
| Secondary: points | 900 a minute for REST (GET 1, writes 5), 2,000 for GraphQL | Not stated (App or installation) | About 190 repos: 3 points per repo per minute, beside up to 300 for the pacer's 60 writes (estimate) |
| Secondary: concurrency | 100 requests at once, REST and GraphQL together | Not stated | Never: the listings are sequential |
| Secondary: CPU | 90 s per 60 s, 60 of them GraphQL | Not stated | Unknown: costs aren't published |
| Secondary: content creation | 80 a minute, 500 an hour | Not stated | Never: polls only read. This is ADR-0011's write budget |

**The REST primary limit as repos grow** (estimate). Cost = 180 × repos + 22 × Tickets an hour. The limit assumes the "beyond 20" reading and no extra users. Read as "50 for every repository" once past 20, each idle and default-budget ceiling rises by about 8 repos (38 and 30). The a4-pace ceiling stays at 9.

| Tickets an hour | Ticket requests | Repos per installation (5,000 + 50 per repo past 20) | Enterprise Cloud (15,000) |
| --- | --- | --- | --- |
| 0 (idle) | 0 | **30** | 83 |
| 45 (default write budget, ADR-0011) | ~990 | **23** | 77 |
| 150 (a4's pace, budget raised) | ~3,300 | **9** | 65 |

The user scaling helps a large organization: 100 users add 4,000. But a repo always costs more than the 50 it adds. Repos in different organizations are separate installations with separate limits. So the ceiling is per GitHub organization, not per factory.

## 3. The options

| Option | Repos per installation, idle / at 45 Tickets an hour / at 150 | Filed to claimed | Failure modes | Security | Build effort here |
| --- | --- | --- | --- | --- | --- |
| **Today**: 1-minute poll, 3 listings | 30 / 23 / 9 | ≤ 1 min plus GitHub's listing lag (ADR-0007) | None lost while GitHub lists the activity (ADR-0007). The global cursor stalls for all repos if one fails | No inbound surface | — |
| **(a1) Conditional polling**: stable URLs plus ETags | Idle repos free. About 23 busy / 9 busy; quiet repos limited by poll duration and secondary points, a few hundred | Same, ≤ 1 min | As today. A lost ETag cache costs one full read, never an event | As today | Small: drop `since` from two URLs, stop paging on the cursor (as `/issues/events` already does), keep ETags per repo and listing in Lambda memory. Parallelize repos past about 100 |
| (a2) Longer intervals for idle repos | At 15 min idle, 12 an hour each, less than the 50 a repo adds: idle repos stop binding / 23 busy / 9 busy | Up to the idle interval for a quiet repo's first Ticket | As today, but needs a cursor per repo | As today | Moderate: per-repo cursors and schedules change ADR-0007 |
| (a3) Org-wide events endpoint | — | 30 s to 6 h | Rejected: `GET /orgs/{org}/events` lists *public* events, and the events API "is not built to serve real-time use cases" ([events](https://docs.github.com/en/rest/activity/events)) | — | — |
| (a4) Search as a change detector | Search bucket separate. One query an org a minute is 60 an hour | Unknown: index lag isn't documented | Results lag by an unknown amount, so the cursor can't trust them. Capped at 1,000 results. No label actor, so reads follow per change | As today | Moderate. Not recommended while lag is undocumented |
| (a5) GraphQL listing | About 1 point per repo per poll on the separate GraphQL bucket (estimate, 10 repos a query with 50 issues × 50 timeline items each): about 400 repos, and REST left to the Tickets | ≤ 1 min | Trigger IDs change from REST IDs to node IDs, so the switchover needs care to avoid a second Run per Trigger | As today | Moderate to large: rewrite `listActivity` and its tests |
| **(b) Webhooks into SQS** (#28) | Polling 12 an hour per repo (15-min reconcile). The limit grows faster (50 per repo), so repos don't bind up to the 12,500 cap (about 170 repos), even at 150 Tickets an hour (3,300 + 12 × repos) | Seconds (not published by GitHub, not measured here) | GitHub "does not automatically redeliver failed webhook deliveries" ([failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)), so the poll stays. A delivery waits up to 15 min plus the 5-min overlap if dropped | Public endpoint. HMAC-SHA256 in `X-Hub-Signature-256`, with no timestamp in what is signed ([validating](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)), so replay protection is the factory's job | Built (1,632 lines with tests), but behind `main` (below) |
| (c) More Apps or installations | × K for every limit, the write budget included (ADR-0011 is per App) | As the intake used | As the intake used. Several bot identities on PRs | K private keys. GitHub "will determine abuse or excessive usage of the API" at its discretion, and "You may not share API tokens to exceed GitHub's rate limitations" ([terms §H](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)). Splitting one organization's repos across Apps to dodge a limit is a gray area | Moderate: registry maps repo to App. `core-handler.ts` reads one `GITHUB_APP_ID`, and the Ledger's pacer item is keyed by App |
| **(d) Hybrid**: webhooks first, slow reconciling poll | As (b). With (a1) on the reconciling poll, idle repos cost nothing | Seconds. ≤ 20 min for a dropped delivery | Covered by the poll and cursor. GitHub can also redeliver anything "in the past 3 days" via the API ([redelivering](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)) | As (b) | This is #28's design. Adding (a1) is small |

### (a1) in more detail

Today's URLs can never return a 304: `since` moves every minute. With stable URLs, page 1 of `/issues?state=all&sort=created&direction=desc`, `/issues/events` and `/issues/comments?sort=created&direction=desc`, an unchanged page 1 means nothing new on any page. GitHub: "Making a conditional request does not count against your primary rate limit if a `304` response is returned and the request was made while correctly authorized with an `Authorization` header" ([best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)).

- **Busy repos still cost 180 an hour.** A repo with a Ticket in flight changes page 1 of all three listings most minutes, because the factory's own comments, labels and PRs land there. So the limit moves from repos *registered* to repos *busy at once*, which the write budget already holds down: 45 Tickets an hour factory-wide can keep at most a few dozen repos busy, and one repo can carry them all (a3 merged about 125 an hour on one repo).
- **Not confirmed in the docs:**
  - whether a 304 costs a secondary-limit point;
  - whether an ETag still matches after the installation token rotates, since the factory mints a new one about hourly;
  - whether issue listings on page 1 change their ETag on every label or comment.

  The first two decide whether quiet repos are truly free. A single request pair with an installation token, comparing `x-ratelimit-used` before and after a 304, settles the primary-limit question before anything is built.
- **Poll duration becomes the next limit.** Each repo costs 3 sequential round trips per poll, inside a 5-minute Lambda timeout and a 1-minute schedule. At an assumed 0.1–0.2 s each (not measured here; the `github-call` log's `durationMs` has it), about 100–200 repos fit in a minute sequentially. Past that, the listings need to run in parallel, under GitHub's 100 concurrent requests.

### (b) What the parked branch has, and what it would take

`git diff main...issue-28-webhooks`: 22 files, +1,632 lines, 2 commits from 2026-12-08, based 23 commits behind `main`.

- **What it builds:** a public `POST /github` on API Gateway, behind WAF (GitHub user agent, 600 requests per 5 min per IP, Amazon's IP reputation list), throttled to 20 a second. A receiver Lambda checks `X-Hub-Signature-256` in constant time, fails closed without the secret, refuses bodies over 1 MiB and events over an hour old, and enqueues a reduced envelope to SQS. It holds no GitHub credential. The core consumes the queue, rereads what decides who acted from GitHub (a label's actor from `/issues/<n>/events`, a PR's branch from `/pulls/<n>`), dedupes `X-GitHub-Delivery` in a 24-hour TTL table, and takes the poll's intake path, write-access check included. The poll drops to 15 minutes as the reconciling poll, with a DLQ, an age alarm, and the stalled-intake alarm at 30 minutes. It's all behind `-c intake=webhooks`.
- **Per-event cost:** one read per Task label and one per PR comment, as the poll spends today (branch ADR). So webhooks save the fixed 180 an hour per repo and nothing per Ticket.
- **To unpark it:**
  - Rebase. `git merge-tree` shows conflicts in `factory-core.ts` (main's poll now admits new work in one pass at its end, ADR-0011, and `intake()` needs the same), `github-app-adapter.ts` and `core-handler.ts`.
  - Renumber its ADR: it is 0011, now taken, so 0015.
  - Re-review the endpoint under the exposure rule, since it gives up the stack's "nothing listens outside the account" (`infra/factory-stack.ts`).
  - Install the webhook on the App by hand.
  - Deploy and measure latency.

  My estimate is a day or two of work, mostly the rebase and the review.

## 4. Recommendation

**Cheaper polling gets far enough for now. Don't unpark #28 for request cost alone.**

1. **Check the 304 first.** Make one conditional request with an installation token and compare `x-ratelimit-used` before and after. If 304s are free, build (a1). That takes the ceiling from about 23–30 *registered* repos per installation to about 23 *busy* repos at the default write budget, with a few hundred quiet ones beside them (estimate; poll duration and secondary points bound it). Filed to claimed stays under a minute, and there's still no inbound surface.
2. **Unpark #28, as the hybrid (d), when any of these holds:**
   - The 304 check fails.
   - The write budget is raised toward a4's pace. At 150 Tickets an hour the Tickets take about 3,300 of 5,000 and leave polling only about 9 busy repos, while with webhooks repos don't bind up to GitHub's 12,500 cap.
   - A single organization needs more than about 20 repos busy at once.
   - Intake under a minute matters.

   Put (a1) on its reconciling poll as well.
3. **Before either, notice that the Tickets cost more than the polling at any real throughput.** At 45 Tickets an hour they cost about 1,000 requests an hour, the same as 5–6 repos' polling. At a4's pace they cost 3,300, more than 18 repos' polling. Cutting the 22 requests per Ticket (`changedFiles` 4, and 2 each of `readTicket`, `findPullRequest`, `readFile`, `compareCommits` and `markPullRequestReady`) is the other lever, and neither intake design touches it.
4. **Use more Apps (c) last.** Separate organizations already get separate installations and limits. Splitting one organization's repos across Apps multiplies every limit, but GitHub decides "abuse or excessive usage" at its discretion.

## 5. What was built (#35), and what the live check must confirm

(a1) is built, in the adapter only (`src/adapters/github-app/github-app-adapter.ts`, `listing-cache.ts`). The GitHub port, the core and the fakes are unchanged, and ADR-0007's guarantees hold, so there is no ADR.

**The listings.** No URL carries `since` now, so each is the same from poll to poll:

| Listing | Was | Now |
| --- | --- | --- |
| Tickets opened | `/issues?state=all&sort=created&direction=desc&since=<from>`, every page | `/issues?state=all&sort=created&direction=desc`, until a page reaches past the window |
| Task labels | `/issues/events`, until a page reaches past the window | unchanged |
| Comments | `/issues/comments?sort=created&direction=asc&since=<from>`, every page | `/issues/comments?sort=created&direction=desc`, until a page reaches past the window |

All three are newest first by creation, and every event the factory reads is filtered on its creation time, so a page holding anything older than the window means no later page holds anything in it. Paging stops there, as `/issues/events` already did. Anything filed while a listing is paged pushes items down onto the next page, to be read twice, never past the stop. Next-page links are still followed on the repo's own URL (the a2 bug, Q1 in `findings.md`), and a window with more than 10 pages still never moves the cursor past activity no poll saw. Since #44 it is read oldest part first and cut, rather than failing the poll (ADR-0007). With `since` gone, the Tickets listing no longer pages through every issue the factory itself touched in the window, so a burst reads fewer pages than before.

**The ETags.** A `ListingCache` lives at module scope in the core Lambda, beside `InstallationTokens` (ADR-0013). For each page's full URL, it keeps the ETag and the page's items, cut down to the fields `listActivity` reads, and the page's next link. Each page request carries `If-None-Match`. A 304 yields the cached items and link: the same answer the 200 gave. The adapter doesn't treat 304 as "return nothing", because a poll can fail on a later repo, or stop at 200 events (ADR-0007), after an earlier listing's ETag was stored. The next poll must reread that window, and an empty answer there would lose those events. So the window and the cursor still decide what's new. On an idle repo, the cached items soon all fall before the window, and the poll returns nothing. The cache holds at most 2,000 pages, the least recently used dropped first. A cold instance, or a dropped page, costs one full read, never an event.

**Tokens.** The cache is keyed on the URL, never the token, so the hourly token rotation sends the same ETag. Whether GitHub still answers 304 to it is unknown. Its responses `Vary` on `Authorization`, and the docs don't say whether the ETag depends on the token. If it doesn't match, each listing pays one 200 per token rotation per instance, about 3 requests an hour per repo instead of 180, so the saving mostly holds.

**Smaller changes.** Each `github-call` entry now has `rateLimitUsed` (`x-ratelimit-used`) beside `rateLimitRemaining`, for every request, 304s included. The load report counts 304s per step in a "Not modified (304)" column, apart from errors. A listing item from a deleted account (GitHub sends a null user) is now skipped. Before, it failed the poll.

**The live check, on an idle deploy.** With no Tickets in flight, run this in Logs Insights on the core Lambda's log group over 15 minutes:

```
fields @timestamp, message.path, message.status, message.rateLimitUsed, message.rateLimitRemaining
| filter message.event = "github-call" and message.step = "listActivity"
| sort @timestamp asc
```

1. **304s happen.** After each warm instance's first poll, the three listings answer 304, not 200. If they're all 200 on an idle repo, page 1's ETag changes with nothing new on it, and (a1) saves nothing.
2. **304s are free.** Across a run of 304s, `rateLimitUsed` stays flat and `rateLimitRemaining` doesn't fall. They drop back at GitHub's hourly reset, so compare neighbouring polls. Another step on the same installation also moves them, so filter the same window on every step to be sure nothing else ran. If `used` rises by 3 a poll, the 304s cost what a 200 does, and the recommendation falls back to unparking #28.
3. **ETags outlive a token rotation.** Find the `mintToken` entry with `forStep: "listActivity"` that refreshes the token, about every 55 minutes per instance. Check whether the listings right after it answer 304 or 200. 304 means the ETag isn't tied to the token. 200 on all three, then 304 again, means it is, and costs those 3 requests an hour per repo.
4. **Secondary points.** Nothing logs these, and the docs don't say whether a 304 costs one. Watch for any `retryAfterSec` on a listing as repos grow.

**Live check result (2026-12-09, deployed at 03:20Z, idle repo).** Check 1 passed: after the cold instance's first poll (three 200s, `used` 31 → 33), all three listings answered 304 on every poll from 03:21 to 03:34, 42 in a row. Check 2 passed: `used` stayed at 33 across them. The only increase in the window, to 34 at 03:29, was a snapshot tick's `mainTip` read, not a listing. So **a 304 costs no primary rate limit, and an idle repo now costs 0 requests an hour instead of 180.** Check 3 (ETags across a token rotation) is still open: the 03:38Z deploy reset the instance before its listing token was due for a refresh. Even in the worst case, it costs about 3 requests an hour per repo.

Over a load test, the report's per-step table shows `listActivity`'s 304s beside its requests. A busy repo still answers 200 most minutes, because the factory's own comments and labels change page 1.

## What I couldn't confirm in GitHub's docs

- Whether the REST repo scaling counts every repo once past 20, or only those beyond 20. The REST page says "for each repository"; the GraphQL page says "beyond 20".
- Whether a 304 costs a secondary-limit point, and whether ETags survive a change of installation token.
- Whether the secondary limits (900 points, 100 concurrent, CPU) are per App or per installation.
- Whether installation-token mints count against the 2,000-an-hour token limit (as ADR-0013 noted).
- Whether git over HTTPS counts against the REST limit. a4's numbers suggest not.
- Webhook delivery latency and ordering. Neither is published.
- Search index lag, and whether `repo:` qualifiers count toward search's 256-character limit.
