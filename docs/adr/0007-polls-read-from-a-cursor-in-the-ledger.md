# Polls read GitHub activity from a cursor in the Ledger, not a fixed lookback

Each poll used to read the last 5 minutes of GitHub activity. In load test a2 (#19), polls failed for several minutes during a burst, and the 29 Tickets filed meanwhile fell out of the window. They were never claimed, and nothing alerted. Any outage longer than the lookback lost work this way.

Now a poll reads from the **poll cursor**, a timestamp kept in the Ledger. The cursor moves only past events a poll has handled:

- A poll that handles everything moves the cursor to 5 minutes before it started. Polls still overlap by 5 minutes, because GitHub's listings can lag, and Trigger IDs make rereading harmless.
- A poll claims at most 200 new Triggers, oldest first. If more are waiting, it moves the cursor to the first event it didn't handle and stops. Events the Ledger already holds, and events refused for lack of write access, don't count toward the 200: counting them let 200 handled events that share the cursor's timestamp fill every later poll, so the cursor never moved (#37). After an outage, the backlog is worked off over several polls, so no poll runs long enough to time out and leave the cursor stuck.
- A window too long for one read comes back **cut** (#44). The adapter reads at most 10 pages of 100 per listing. Past that, it reads the window's oldest part and says the time up to which that part is complete, `cutAt`. The poll handles only events before `cutAt` and moves the cursor no further than it, so the next poll reads on from there. With several listings and repos, the answer is complete only before the earliest cut. So a backlog of any size drains on its own, oldest first, and no poll skips an event.
- A poll that fails moves nothing, so the next poll reads the same window again. The cursor never moves backwards, so a slow poll can't undo a later one.
- The first poll, with no cursor yet, reads the last 5 minutes as before.

A finished poll logs a `poll-finished` entry. The **stalled-intake alarm** fires when none arrives for 10 minutes. That covers polls that fail, time out or stop being scheduled. The cursor keeps the Tickets safe in the meantime; the alarm tells a human that intake has stopped. Polls that finish but never catch up are a separate failure, which this alarm can't see: the **intake-behind alarm** fires when every finished poll for 30 minutes stopped at its cap or read a cut listing (#37, #44).

### How a listing is cut (#44)

Each poll first reads every listing newest first from page 1, on URLs that don't change, so idle polls get 304s (#35). Only a listing whose window runs past 10 pages is read again, oldest part first. How depends on what the endpoint offers (GitHub docs, REST API 2022-11-28):

| Listing | Order | `sort` / `direction` | `since` | Backlog read | Complete before |
| --- | --- | --- | --- | --- | --- |
| `/issues` (Tickets opened) | newest first by creation, as the adapter asks | `created`, `updated` or `comments`; `asc` or `desc` | Yes, but on *last update* | `sort=created&direction=asc&since=<cursor − 1 s>`, 10 pages | the last item read |
| `/issues/comments` | newest first by creation, as the adapter asks | `created` or `updated`; direction ignored without `sort` | Yes, on last update | `sort=created&direction=asc&since=<cursor − 1 s>`, 10 pages | the last item read |
| `/issues/events` (labels) | newest first; not documented, and the adapter relied on it before | None | None | Seek: probe `page=N` (20, 40, 80, …, then halve) for the first page that reaches past the window, then follow next links from 7 pages before it | the newest item on the first page read |

- An oldest-first read is safe to page forward: new items go on the end, and an older item updated in the window only pushes items onto later pages, to be read twice. `since` is "updated after", to the second, so the read starts a second early. It also returns older issues updated in the window, which are skipped.
- The seek is safe for the same reason as newest-first paging. When the first page is read, everything older in the window is on it or after it. New activity only pushes items down. The probes only choose where to start: if paging forward from there doesn't reach the window's start within 10 pages, the poll fails, as before. If GitHub ignored `page`, the read would start at page 1 and fail the same way, never cut wrongly. The seek gives up past page 10,240, about a million events.
- A 304 still gives the same answer as the 200 it stands for. The cut is worked out from the items, so a poll that fails after a cut reads the same cut again. Oldest-first URLs carry the moving `since`, so a backlog doesn't get 304s. That costs only while it drains.

## Consequences

- An outage of any length delays Tickets but loses none, as long as GitHub still lists the activity.
- A window longer than 10 pages (an outage of many hours on a busy repo) no longer needs a human. Before #44 it failed every poll, so the cursor held and a human had to move it. Now polls drain it: at most 200 claims and about 800–1,000 events per listing per poll. The cut only ever moves the cursor to a time before which the listing is complete. A truncated listing taken as whole would move the cursor past activity no poll saw, which is the silent loss this ADR removes.
- A cut listing costs more requests: the 10 newest-first pages, then 10 oldest-first pages, or for issue events up to about 25 probes (6 for a 2,500-event backlog) and 8 pages. That's per cut listing per poll, only while a backlog drains.
- Some backlogs still can't drain alone. A cut makes no progress if more than 1,000 issues or comments filed before the cursor were updated after it, or if about 700 issue events share one second. The intake-behind alarm fires, and a human has to move the cursor. Deep `page=N` on `/issues/events` has not been tried on real GitHub. If GitHub refuses it, polls fail as before #44, and the stalled-intake alarm fires.
- One repo's backlog holds back the cursor for all repos, since the answer is complete only before the earliest cut. Other repos' newer events wait until it drains.
- Deleting an item while a listing is paged can shift a later item onto a page already read. That was already true of newest-first paging, and a deleted Ticket or comment is rarely a Trigger.
- An event that always makes the poll fail (a "poison" event) stops the cursor at that event, and the alarm fires. A human has to look. Handling one event's failure without failing the whole poll is a possible follow-up.
- The overlap means each event is read in about six polls. A poll skips any Trigger the Ledger already holds before asking GitHub whether its actor has write access, and asks at most once per repo and person per poll. Each new Trigger is still checked against GitHub's current permissions, and a revocation applies from the next poll, so the prompt-injection boundary is unchanged. That took write-access checks from about 6 per Ticket to 1, or fewer in a burst (#24).
- The cursor is global, across all Target repos. One repo whose listing fails holds back the cursor for all of them, which is safe, since the others just get reread.

## Considered Options

- **Webhooks into a durable queue (SQS, behind EventBridge or a signature-checking Lambda):** the queue keeps every event until it is handled, and no polling budget is spent. It needs a public endpoint and webhook-signature checking. It also still needs a reconciling poll, because GitHub doesn't redeliver failed webhooks on its own. That's more moving parts than this problem needs today. It's the next step if polling's request cost (Q1 in `docs/research/findings.md`) starts to matter.
- **A longer fixed lookback:** cheaper to build, but it only moves the cliff, and every poll would reread a longer window.
