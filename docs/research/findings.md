# Findings: where an AWS software factory breaks at scale

**Status: complete for #19 (2026-12-08). Summary, load tests, verdicts and limits refreshed 2026-12-09 for #26–#35.** This is the project's final deliverable (AGENTS.md): a reasoned answer, per factory component, to "what breaks at scale, and which AWS services help". The summary and the verdicts per component come first. The questions after them (Q1–Q8) hold the evidence behind each verdict.

Evidence comes from three places:

- **Simulation** (`scripts/sim/`): the real factory core on fake ports with a simulated clock, Run durations calibrated from live Runs. Cheap, so it sweeps load, caps and merge contention.
- **Live load tests** (`scripts/load/`, #19, #29): phase A with the stub agent (up to 300 Tickets, cap 10–20), phase B with real agents (24 Tickets, cap 10). These calibrate what a simulation can't know: MicroVM launch behaviour, Bedrock throttling, and GitHub's real limits.
- **External evidence** (`docs/research/scale-evidence.md`): what other teams report.

## Summary: what breaks first, in order

The factory was run live for about 2,450 Runs over seven load tests (up to 300 Tickets with a stub agent at cap 20, 24 with real agents at cap 10) and simulated well beyond that. Things break in this order as load grows:

| Order | What breaks | Where it starts | Measured or projected | What fixes it |
| --- | --- | --- | --- | --- |
| 1 | **Merging, per repo.** Fast-forward-only merging sends every other ready PR back through rework after each merge. | About 4 Tickets an hour, or 3 ready PRs at once, on one Autonomous repo | Measured: 3 of 10 and 3 of 24 Tickets merged in bursts; the rest escalated. With the merge lane: 23 of 24 (b2, b3), and 299 of 300 stub Tickets at about 150 an hour (a4) | Built: a per-repo merge lane (#21, ADR-0008), with conflicting PRs keeping their place (#30, ADR-0010). b3 merged all four Tickets that conflict on one file |
| 2 | **Ticket intake.** Polling with a fixed lookback silently drops Tickets whenever polls fail for longer than the lookback. | Any poll outage over 5 minutes; a paging bug caused one at 100 Tickets in 5 minutes | Measured: 29 of 100 Tickets lost, with no alert | Built: a poll cursor in the Ledger and a stalled-intake alarm (#20, ADR-0007) |
| 3 | **The steps between Runs.** A transient fault after a Run leaves its Ticket with a label and no next Run. | Cap 10 on one repo: 1 of 24 Tickets stranded in b3, 1 of 300 in a4 (cap 20); a3 lost 1 finished Run | Measured: an agentd 502 just after a job started (#32), a failed Run with no follow-up (#33), `fetch failed` in RunFinished (#31), a DynamoDB transaction conflict on a queued Run's item (#34). Found by fault-injection test: crashes between Ledger writes (ADR-0016) | Built: every step after a Run is safe to repeat, transient faults are retried, a failed Run is retried twice then escalated, and the sweep finishes any half-done step (ADR-0012 to ADR-0016). a5 (100 Tickets, cap 20, after the fixes): 100 merged, 0 failed or stranded |
| 4 | **GitHub's write budget, per App.** It binds by the factory's policy, not by anything GitHub was seen to enforce. | About 45 Tickets an hour per App, at the 450-an-hour default budget | Measured: a4 made 1,998 writes in its heaviest hour at cap 20, about 4 times the documented 500, with no 403, 429 or `retry-after`. The budget stays at 450 because GitHub warns it may ban integrations that keep going while rate-limited (ADR-0011) | Built: one paced writer per App identity, 60 writes a minute, and admission against the hourly budget (#27, ADR-0011). Raising `-c githubHourlyWriteBudget` is the owner's call. No AWS service removes it |
| 5 | **Polling, per installation.** Every busy repo costs 180 requests an hour of the installation's 5,000. | About 23 busy repos per installation at the default budget; about 9 at a4's pace | Projected from measured costs: 3.0–3.2 listing requests a poll and 22 requests per merged Ticket (a3, a4). Measured (#35): 42 idle 304s cost no rate limit | Built: conditional polling with ETags, so idle repos are free (#35). Webhooks into SQS (#28) are parked; unpark them if the budget rises toward a4's pace, one organization needs more than about 20 busy repos, or intake under a minute matters (`polling-cost.md`) |
| 6 | **Bedrock quotas.** | Far beyond rows 1–5: phase B used about 0.1% of the Opus quota | Measured: no throttles in 808 calls | Admission against TPM, as `aws-service-fit.md` §5 designs; not needed yet |
| 7 | **The Runner.** | About 1,000 concurrent MicroVMs (memory quota) or 300 launches a minute | Measured: 3 s start (phase A), no launch failures in about 2,450 Runs | Quota increases |

Rows 3 and 5 are new since 2026-12-08; the earlier rows keep their order, and row 3 sits above the write budget because it stranded Tickets at cap 10, below where the budget binds.

Two costs grew with load before anything broke, and both are fixed and measured in a3: a stub implement Run fell from about 129 s to about 14 s (#23), and review's queue wait p90 from 13 minutes to 4 s at 100 Tickets (#22, with #23 in the same test).

Measured from the bill (`cost-per-change.md`, #41): a merged Ticket cost $2.73 in b1, before the merge lane, mostly in churn on Tickets that never merged, and about $0.19 with the lane (b2, b3). So the merge lane is also the biggest variable-cost lever. An idle deployment costs about $645 a month, 97% of it the egress networking (two Network Firewall endpoints are $577), so below about 110 Tickets a day the fixed cost dominates: about $2.31 per merged Ticket at 10 a day, $0.66 at 45 and $0.33 at 150, before reviewer time.

**For the AGENTS.md hypotheses:**

- **Tracker.** A traditional tracker does run into trouble, but in its API, not its concurrency: intake lost Tickets, and polling caps the repos per installation. A queue helps with durable intake, not with claims.
- **CodeCommit as a mirror.** Not needed: reads never came close to a limit.
- **Orchestrator.** It needs a scheduler's policies (per-repo lanes, stage ordering, GitHub write budgets) more than a scheduler's compute placement. It also needs a reconciler. At cap 10–20, what stranded Tickets was transient faults between steps, not capacity. So every step after a Run must be safe to repeat, and the sweep must be able to finish any half-done one. Step Functions plus a DynamoDB cap held at every load tested.
- **Runner.** Lambda MicroVMs replaced AgentCore Runtime, and they were never the constraint.
- **Observability.** CloudWatch Logs Insights was enough to find every problem above. What was missing was alarms. Alarms on stalled or lagging intake (#37), a stranded Ticket (#38, ADR-0017), a starved queue and deferred writes are now built.

## Calibration

| Quantity | Value | Source |
| --- | --- | --- |
| implement Run (claim to outcome) | p50 197 s, p90 406 s (n=5) | live Runs to 2026-12-08 |
| Verify Run | p50 97 s, p90 159 s (n=3 passing) | live Runs |
| review Run | p50 160–190 s (n=3) | live Runs |
| rework Run | p50 190 s (n=2) | live Runs |
| MicroVM start from snapshot | p50 3.0 s | spike (ADR-0005) |
| Runner start under load (slot to first heartbeat) | p50 3 s, max 7 s (n=395) | phase A (`load-test-a1.md`, `load-test-a2.md`) |
| Run floor: a stub Run that does no work | 2.1 min (Verify 1.5 min) | phase A |
| `RunMicrovm` rate | 5/s (increase to 20/s pending) | spike |
| Account MicroVM memory | 4,096 GB, so about 1,000 concurrent 4 GB VMs | spike |
| MicroVM compute | about $0.30 per VM-hour (4 GB / 2 vCPU baseline) | spike |

## Q1. Ticket tracker: is GitHub Issues plus a DynamoDB Ledger enough, or does it need a queue (SQS, Kinesis)?

- Evidence: duplicate or racing Runs under bursts (sim and phase A); Claim and coalescing behaviour; how much of the GitHub request budget polling spends at N Tickets.
- Expected shape of the answer: the Ledger, not the tracker, is the source of truth for claims, so the tracker's concurrency doesn't matter. The open question is whether polling GitHub costs more than webhooks into a queue would.
- **Phase A (`load-test-a2.md`): polling lost Tickets, silently.** 100 Tickets filed over 5 minutes put more than 100 items in each poll's window. The adapter rejected GitHub's next-page link (it names the repo by ID), so every such poll failed. Each poll looks back a fixed 5 minutes, so the 29 Tickets filed while polls were failing fell out of the window and were never claimed. Nothing alerted, and the load report didn't show it either; only the count of Tickets with Runs did. The paging bug is fixed (79c90c8). The design flaw, a fixed lookback that drops work whenever polls fail for longer than the lookback, is fixed too: polls now read from a cursor in the Ledger, and a stalled-intake alarm fires when it stops moving (#20, ADR-0007). Webhooks into a durable queue (SQS) would also have avoided it. This was the first concrete argument for a queue in front of the tracker.
- With paging fixed, Claims held: 100 Tickets, 300 Runs, no duplicate or racing Runs.

## Q2. Git host: when do GitHub's limits bind?

- Evidence: GitHub writes per Ticket and per minute (`github-call` entries, phase A and B); the Tickets per hour at which writes reach GitHub's content-creation limit (about 80/min, 500/h), from the simulation scaled by measured writes per Ticket; any 403 or 429 with `retry-after`.
- Also: git fetch and push load per Run (`git` entries) and whether a mirror or EFS cache would matter.
- **Simulation (`sim-results.md` §1, §7):** a Ticket's clean path costs about 8 GitHub writes (PR, check run, review, comments, push, fast-forward); churn raises that to 12–14. GitHub documents about 80 content-creating requests per minute and 500 per hour. If those apply per App, the factory's whole throughput is capped near **60 Tickets an hour**, far below what compute allows: at 240 Tickets an hour over 50 repos it makes about 2,000 writes an hour. Which writes count as content-creating (check runs, labels, pushes) and the limit's scope are still to measure (phase A, and open question 2). If it holds, the git host's write budget, not compute, is the first factory-wide limit.
- **Phase A:** the simulation's write counts hold. a1 (10 Tickets, Autonomous) made 13.2 writes per Ticket against the simulation's 13.1. a2 (100 Tickets, non-Autonomous, so no merge) made 7.0. At cap 10, the peak was 30 writes and 171 requests a minute, with no 403 or 429 and at least 3,828 of the hourly rate limit left. So the cap, not GitHub, bound phase A. GitHub's limits start to matter at about 25 concurrent Runs (80 writes a minute). Two avoidable costs showed up: `hasWriteAccess` made 358 requests for 100 Tickets (one per event, uncached), and polls alone were 256 requests.
- **a3 (`load-test-a3.md`, #24 and the faster Runs):** write-access checks fell from 358 to 7 for 100 Tickets. Writes per Ticket were 10.0, now including the merge. Writes peaked at **78 a minute**, against 30 in a2, because Runs are now about 8 times shorter and land their writes close together. That is just under GitHub's limit of about 80 a minute, at only cap 10, with no 403 or 429. So the per-minute limit, not only the hourly one, now binds at today's cap in a burst. The paced writer and write budget (#27) are needed before the cap goes up.
- **External evidence (`scale-evidence.md` §2):** it's tighter than that. GitHub also has a 900-points-per-minute secondary limit (most writes cost 5 points), gives no way to read secondary-limit status, and asks integrations to send mutations one at a time, at least a second apart, warning that ones that keep going may be banned. So the factory needs one paced writer per GitHub identity, at no more than about 60 writes a minute, rather than each Run writing on its own.
- **After the merge lane (#24, `.scratch/triage-24.md`):**
  - In the simulation, a merged Ticket now costs about 9 API writes, 1 git push and about 23 REST requests. Under the race it cost 18–98 writes in a burst.
  - The core now checks write access once per new Trigger rather than at every reread, which took the checks from about 6 per Ticket to 1. A revocation still applies from the next poll.
  - Three findings sharpen the verdict:
    - **The hourly limit binds first.** At 500 content-creating requests an hour, the factory tops out at about 55 Tickets an hour, which is about 10 concurrent Runs *sustained* (about 6 Tickets an hour per concurrent Run). The 80-a-minute limit binds only in bursts, at about 25–30 concurrent Runs. a2 came closest: about 500 writes in 43 minutes, with no pushback. So admission against an hourly write budget matters before a paced writer does.
    - **Polling caps the repos per installation.** Polling costs 180 requests an hour per repo, so one installation's 5,000 an hour runs out at about 30 repos, or about 23 with Tickets flowing at the default write budget (`polling-cost.md`).
    - **Token mints aren't logged.** The factory mints a token for every step, about 1.8 requests for each one it logs. They don't count against the primary limit. If they count against GitHub's 2,000 token requests an hour for Apps, which the docs leave open, that limit binds near 15 concurrent Runs.
- **a3 also went past the hourly limit without pushback:** about 1,000 writes in 55 minutes, twice the documented 500, and GitHub never returned a 403 or 429. Either these writes don't all count, or the limit isn't enforced at this scale. Neither is documented.
- **The paced writer and write budget (#27, ADR-0011, `write-budget-results.md`):** every GitHub write now reserves a send time on one Ledger item per App, 1 s apart. A rate-limit 403 or 429 holds every writer until GitHub's time. New Tickets are admitted only while the hour's budget, 450 by default, covers them and the Tickets already under way. In the simulation:
  - **Per minute:** a3's burst peaked at 60 writes in any 60 s, against 93 unpaced, and 60 against 147 at cap 20. Pacing alone costs a burst of 14-second Runs 25–33% in makespan, and real-agent loads 2–3%.
  - **Per hour:** with the 450 budget, no load went over 449 writes in any 60 minutes, and no finished Run's write was deferred. The budget sets the pace: a3's 100 Tickets take 125 minutes instead of 37, and 3 hours of 60 Tickets an hour take 267 minutes instead of 193 (p50 filed to merged 40 minutes instead of 11).
  - So the factory now holds itself to GitHub's documented limits, at a cost of about 45 merged Tickets an hour per App. Since a3 exceeded them unchallenged, the next load test should raise the budget (`-c githubHourlyWriteBudget`) and watch `write-pushback` to find GitHub's real limit.
- **a4 (`load-test-a4.md`, #29): GitHub didn't enforce 500 an hour at nearly 2,000.** 300 stub Tickets at cap 20, with the budget raised to 3,000.
  - **Volume:** 2,992 writes and 10,636 requests in 143 minutes. The heaviest 60 minutes held **1,998 writes** (from 23:02:52Z), about 4 times the documented 500. Writes peaked at 62 a minute, the paced writer's ceiling.
  - **Pushback:** none. Every request answered 200 or 201, or git exit 0. There was no 403, 429 or `retry-after`, and the core rate limit never fell below 1,262 remaining.
  - **Admission:** our own budget bound first. Admission held new Tickets back for about 30 minutes, from 23:31 to 00:00, while the last hour's writes plus what the Tickets under way still needed were near 3,000. No write was deferred.
  - **Throughput:** the merge lane, not GitHub, set the pace once admission opened: about 2.5 merges a minute on one repo, about 150 Tickets an hour.
  - **Token mints:** with #26, 207 mints served about 10,600 requests, against about one mint per step before.
  - **Not yet known:** whether there is a ceiling between about 2,000 an hour and the pacer's 3,600, and whether one exists per minute above 60. One repo's merge lane can't push harder; more repos, or a pacer faster than 1 s, would be needed to find out. GitHub's warning about banning integrations that keep going while rate-limited still applies, so the pacer's stop-on-pushback stays.
- **Polling's cost, studied (`polling-cost.md`):**
  - Polling costs 180 REST requests an hour per repo, almost all of it fixed: 3.0–3.2 listing requests per poll in a3 and a4. A merged Ticket costs another 22 requests outside polling.
  - One installation's 5,000 an hour, plus 50 per repo past 20, serves about 30 idle repos, or 23 at the default write budget. At a4's pace (budget raised) it serves only 9.
  - Conditional polling (stable URLs with ETags; GitHub doesn't count a 304 against the primary limit) would make idle repos free and keep about 23 busy repos per installation. Unpark webhooks (#28) if the write budget goes up, or if intake under a minute matters.
  - **Built and verified (#35):** on an idle deploy, 42 listing 304s in a row left `x-ratelimit-used` unchanged. An idle repo now costs 0 requests an hour instead of 180, so the ceiling is about 23 busy repos per installation, not 30 registered ones.
- **The seed fetch, benchmarked (#42, `seed-fetch-benchmark.md`):** every Run fetched the repo's full history into the core Lambda to send a delta of under 1 MB: 1.3 GB in 137 s for kubernetes/kubernetes, 1.1 GB and 1.5 GB of git memory for rust-lang/rust. That passes the core Lambda's 512 MiB /tmp at about 480 MB of pack (about 250 MB for a snapshot build), and its 1,024 MB of memory at about 1 GB of pack. A kept bare repo per Lambda instance now fetches only the new commits: 1.1 MB in 1.1 s for kubernetes/kubernetes. /tmp is raised to 10 GB to hold it (ADR-0020). A cold fetch, and every snapshot build, still pulls full history, so repos the size of rust-lang/rust still don't fit.

## Q3. Orchestrator: does a fixed cap with a FIFO queue hold up, or is a real scheduler needed?

- Evidence: queue wait against arrival rate and cap (sim sweep); peak concurrency; whether Step Functions or Lambda limits show (phase A metrics).
- Compare with the AWS Batch fair-share and SQS fair-queue options in `aws-service-fit.md` §5.
- **Phase A (`load-test-a2.md`):** at cap 10 with 100 Tickets, up to 61 Runs waited for a slot, and the cap was never exceeded. Step Functions had no throttles, failures or timeouts across 388 executions. The FIFO queue has a cost: it starts every queued implement before any Ticket's Verify or review, so Tickets finish in a late wave (queue wait p90: implement 10 min, review 13 min). Running a Ticket's later Tasks first would shorten time to ready without more capacity, and that is a scheduling policy, not a service choice.
- **Stage order, measured (a3, `load-test-a3.md`, #22):** at cap 10 with 100 Tickets, queue wait p90 fell to 89 s for implement, 4 s for review and 7 s for Verify (a2: 10, 13 and 12 minutes). This is with #23's shorter Runs as well, so the two can't be separated in this test. All 100 Tickets merged; half within 22 minutes of being filed, and the last merge came 48 minutes after the first Ticket was filed, about 125 merges an hour on one repo.
- **Simulation (`sim-results.md` §3, §5):** the cap and FIFO queue behave: queue waits stay at zero below the cap, and the cap is never exceeded. But the cap isn't what limits throughput. On one repo, raising the cap from 25 to 100 changes nothing. Across repos, merges scale with the number of repos. A smarter scheduler would mainly help by ordering work per repo (see Q4), not by sharing compute.
- **Stage order (#22, `scheduling-results.md`, ADR-0009):** giving a freed slot to the queued Run furthest along its Ticket, instead of the oldest, cuts filed-to-merged p50 by 26–41% in one-repo bursts and 39–51% in 3-repo bursts, with no extra capacity. Ordering by Ticket age as well gained nothing more. New work pays: in a 100-Ticket burst the longest implement wait grows from 34 minutes to 86–162. Stage order is now the default, and an alarm fires when a queued implement or explore Run has waited over an hour.

## Q4. Merge: what does fast-forward-only merging cost when many PRs are ready at once?

- Evidence: `base-moved` outcomes, Runs and Run-minutes after a base move, and Runs per merged Ticket, against the number of PRs ready together (sim sweep, phase A); real conflicts (phase B's four Tickets that edit one file).
- The design predicts (ADR-0004) that each repo merges one PR per Verify-plus-review cycle, so merge throughput per repo is capped near 1 / (Verify + review time). The sim checks that and finds where a merge lane pays off.
- **Simulation (`sim-results.md` §1, §2, §4): this is the first thing that breaks, and it breaks badly.**
  - One Autonomous repo merges at most **6–7 PRs an hour**: each merge sends every other ready PR back through rework, Verify and review (about 8–9 minutes), and only one of them wins the next race.
  - Steady arrivals keep up to about **4 Tickets an hour per repo**. At 6 an hour, 10% of Tickets escalate; at 20 an hour, 63%.
  - A burst is worse: of 50 Tickets filed together, about 3 merge and 47 are escalated after hitting the 10-Run cap per Ticket, having spent 1,400 Run-minutes of churn per merged Ticket.
  - With no Run cap, everything eventually merges, but 50 Tickets take 17 hours and cost 70 Runs per merged Ticket.
  - These numbers are optimistic: the simulation's merges of `main` never conflict.
  - **Phase B confirms it with real agents (`load-test-b1.md`):** 24 Tickets in a burst merged 3 and escalated 21 (simulated for 20: 3.7 and 16.3). 66 of 69 reviews ended `base-moved`; 733 of the run's Run-minutes came after a base move. Every one of 64 reworks merged `main` in cleanly. The four Tickets that all edit `app/lib/utils.ts` never reached `main`: the race escalated them first, so real conflicts were never tested. At this load the merge race, not conflicts, decides what lands.
  - **Phase A confirms it live (`load-test-a1.md`):** 10 Tickets in a burst on one Autonomous repo merged 3 and escalated 7, against the simulation's 3.3 and 6.7. It took 31.7 Runs per merged Ticket (simulated: 28.9), and 24 of 27 reviews ended `base-moved`. The simulation predicts this failure mode well.
  - **External evidence agrees (`scale-evidence.md` §3):** Uber computed that a one-at-a-time queue at 1,000 changes a day with 30-minute builds leaves the last change waiting over 20 days; Shopify batches 8 PRs and keeps 3 batches in CI. The teams at the highest scale (Anthropic, Cursor) gave up strict pre-merge serialization, testing after merge with automated bisect and revert.
  - Implications: the Run cap per Ticket shouldn't count Runs caused by a base move, and one repo needs a merge lane (serialize the final Verify per repo, or batch several PRs per Verify, as merge queues do).
  - **Merge designs compared (#21, `merge-lane-results.md`):** a model of the merge stage, calibrated to within 3% of the simulation that runs the real core.
    - **A per-repo lane** merges `main` into the next PR itself (GitHub's merge API, no Run), runs one Verify, and fast-forwards. It skips the re-review. It lifts one repo from 3–7 merges an hour to about 23, and holds every Ticket to about 4 Runs. A 24-Ticket burst lands in 61 minutes instead of 287, at 11 Run-minutes per merge instead of 102.
    - **Batching** 4–8 PRs per Verify doubles that, to 40–54 an hour. It only matters above about 20 Tickets an hour per repo; below that, the lane is never saturated.
    - Both stay ahead of the race with 30% merge conflicts or 20% of PRs failing Verify once combined. At 20% integration failures, batches of 8 do worse than batches of 4.
    - Not counting churn Runs against the per-Ticket cap, on its own, stops the escalations but not the churn: a 50-Ticket burst would still take 17 hours at 70 Runs per merge (`sim-results.md` §2).
  - **Built (ADR-0008):** the core now runs the per-repo lane. The simulation of the real core matches the model's lane: 3.9 Runs per merged PR for a 10-Ticket burst (16.5 under the race), with makespans within 10% (`merge-lane-results.md` §0). Not yet measured with real agents.
  - **Measured with real agents (b2, `load-test-b2.md`):** 24 Tickets in a burst, the same load as b1. 23 merged and 1 escalated, against 3 and 21 in b1. Half the Tickets merged within 35 minutes of being filed, and the last merge came 67 minutes after the first Ticket was filed, close to the model's 61. Runs per merged Ticket fell to 4.3, and there were no `base-moved` outcomes. Writes per Ticket fell from 13.6 to 10.5. The one escalation was a real conflict: four Tickets all edit `app/lib/utils.ts`. Each time one merged, the next conflicted and went back through rework, Verify and review, then rejoined the back of the lane, behind another of the four. The last of the four needed three rounds, 11 Runs against a cap of 10. For k PRs that all conflict with each other, the last one pays k−1 rounds. A PR that comes back from a conflict rework should keep its place in the lane, and those Runs shouldn't count toward the cap (#30). The lane logs GitHub's 409 for a conflict as an error in the request table; that is expected, not a failure.
  - **b3, with #30's conflict parking and #22–#25 deployed (`load-test-b3.md`):** 24 Tickets with real agents, four of them adding helpers to the end of `app/lib/utils.ts`, so each pair conflicts. All four conflicting Tickets merged, with 4 reworks in all and no escalation. 23 of 24 merged; half within 8 minutes of being filed, and the last merge came 20 minutes after the first Ticket was filed (b2: 35 and 67). Runs per merged Ticket were 4.4. The 24th Ticket, #533, never got past implement. Its Run failed 20 s in, when the Runner's new check (#23) asked agentd about a job it had just started and got a 502 "no job", and the factory treats that as fatal. Nothing retried the Run, so the Ticket sat with its label and no Run, and no alarm fired (#32, #33).
  - **Fixed (#30, ADR-0010, `lane-conflict-results.md`):** a PR whose lane merge conflicts now keeps its place while it reworks. A PR that conflicts and shares a file with an older PR already in rework waits for that one instead of reworking against a `main` about to move again. The lane's Runs count toward their own cap of 15 per Ticket, not the cap of 10. Simulating b2's load with four Tickets on one file, nothing escalates (0.6 escalations before, matching b2's one), each conflicting PR reworks at most once, and the worst takes 7 Runs instead of 10–11. With six on one file, reworks per conflicting PR fall from 2.1 to 0.8 and the last merge comes 18% sooner. With three groups of four it comes 13% later, because each group's PRs rework one at a time. The load report now counts the lane's 409s as expected answers, not errors. Not yet measured with real agents.

## Q5. Runner: do Lambda MicroVMs launch fast enough, and what does a Run cost?

- Evidence: Runner start latency under load (`runnerStartMs`, phase A); launch throttles or failures; cost per Run and per merged Ticket.
- **Phase A:** the Runner started in 3 s at p50 and 7 s at worst across 395 Runs, with no launch failures, at 10 concurrent. Each Run has about 2 minutes of fixed overhead even when the agent does nothing That is 30–60% of a real Run, and it multiplies under merge churn.
- **Where the 2 minutes went (#23).** From the Run workflow's execution history and the Runner log (all 88 a1 Runs and 228 b1 Runs that succeeded), almost all of it was the workflow's 30-second wait. The Runner moves one phase per check (boot, prepare, work, then deliver or report), so even a job that takes a second costs a full wait. Seeding, delivering and reading the report took seconds each, hidden inside those waits.

  | p50, seconds | Run | in the wait | runner Lambda | heartbeats | handing the Run back to the core |
  | --- | --- | --- | --- | --- | --- |
  | a1 stub implement or rework (34) | 129 | 120 (4 waits) | 2.1 | 0.5 | 6.1 |
  | a1 stub review (27) | 127 | 120 (4 waits) | 1.9 | 0.5 | 4.5 |
  | a1 Verify (27) | 96 | 90 (3 waits) | 1.7 | 0.4 | 3.2 |
  | b1 agent implement or rework (65) | 160 | 150 (5 waits) | 2.3 | 0.6 | 7.0 |
  | b1 agent review (42) | 128 | 120 (4 waits) | 2.1 | 0.5 | 5.3 |
  | b1 Verify (69) | 96 | 90 (3 waits) | 1.7 | 0.4 | 3.8 |

  The first check comes 0.2 s after the MicroVM starts, before it's ready, so booting costs one wait too. That makes three waits (90 s) per agent Run that have nothing to do with the agent, and two per Verify, plus up to 30 s for the work itself, rounded up to the next check.
- **Fixed (#23, ADR-0005).** A check now stays up to 20 s to watch the Runner boot and each job it started itself, and runs them back to back. A stub Run should take about 15 s, not 2.1 minutes, and a Verify whose recipe fits in the window about 20 s, not 1.5 minutes. A real agent Run should save about 90 s. The workflow and its 30-second wait are unchanged, so the end of a long agent job is still seen up to 30 s late. Not yet measured on the deployed stack.
- **Measured (a3, `load-test-a3.md`):** with the stub agent, implement took about 14 s from slot to outcome (8 s to the first heartbeat, then 0.1 min of work), against about 129 s in a2. Verify took about 21 s, against about 93 s. Both match #23's estimates. The first heartbeat now comes 8–18 s after the slot instead of 3 s, because it arrives at the end of the check that boots the Runner, so the "Runner start" column is no longer comparable with earlier reports.
- From the spike's limits, the Runner is far from binding: `RunMicrovm` at 5/s allows 300 starts a minute, and the memory quota allows about 1,000 concurrent VMs. The simulations above never need more than 100.

## Q6. Models: when does Bedrock throttle?

- Evidence: `InvocationThrottles` and tokens per profile at phase B concurrency; tokens per Ticket per Task.
- **Phase B (`load-test-b1.md`):** no throttles across 808 invocations at 10 concurrent agents. The account's quotas are 30M tokens a minute for Opus 5.5 and 6M for Sonnet 5.5, and phase B used about 2.3M tokens in 55 minutes, nearly all cache reads. Bedrock is nowhere near binding at this scale. The load-test Tickets were small, so a real backlog would use more tokens per Run. Even so, quotas would bind long after the merge race and GitHub's write limits do.

## Q7. Observability: what did we need, and what was missing?

- Evidence: what it took to answer Q1 to Q6 (the Ledger timings and GitHub call log were added for #19); the gaps that remain (in-Run agent telemetry, OTel).
- **Phase A:** the poll failures that lost 29 Tickets (Q1) were in the core Lambda's error log, but nothing alarmed on them, and the load report counts Run outcomes, not failed polls. The factory needs an alarm on failed polls and a check that every Ticket filed was claimed.

## Q8. Cost per merged Ticket

- Evidence: MicroVM time, Bedrock tokens, and other services, per merged Ticket (phase B).
- **Phase B (`load-test-b1.md`), at list prices:**

  | | Runs | Bedrock | per Run |
  | --- | --- | --- | --- |
  | implement (Opus) | 24 | $1.12 | $0.047 |
  | review (Sonnet) | 69 | $0.95 | $0.014 |
  | rework (Opus) | 64 | $1.17 | $0.018 |
  | Verify (no model) | 88 | – | – |

  About $3.25 of Bedrock and about $2.50 of MicroVM time (roughly 8 VM-hours at $0.30), so about $5.75 for the run: **about $1.90 per merged Ticket, or $0.24 per Ticket filed.** Cache writes cost as much as output tokens, so each Run's fresh context matters as much as what the agent writes. These were small Tickets. The figure that scales is the churn: 21 of 24 Tickets were paid for and never merged, and most of the run's Run-minutes came after a base move. So the merge lane (Q4) is also the biggest cost lever.
- **Superseded by `cost-per-change.md` (#41, 2026-12-09), from Cost Explorer and the factory's own metrics:**

  | | b1 (before the lane) | b2 (lane) | b3 (lane) |
  | --- | --- | --- | --- |
  | Variable cost of the run | $8.20 | $4.87 | $3.75 |
  | of which Bedrock | $3.57 | $2.51 | $2.37 |
  | of which MicroVM compute and snapshot reads | $4.22 | $2.07 | $1.12 |
  | Per merged Ticket | $2.73 | $0.21 | $0.16 |

  The $1.90 above missed MicroVM snapshot reads (about 4.9 GB, $0.0076, per launch), the 10% Bedrock charges on `us.` cross-region profiles, and the smaller services. Step Functions, Lambda and DynamoDB cost $0.001–$0.004 per merged Ticket. Networking adds nothing that varies (0 GB through the firewall), but it is most of the **fixed cost: about $645 a month idle**, $577 of it the two Network Firewall endpoints. Fully loaded, at $0.19 variable: **$2.31 per merged Ticket at 10 Tickets a day, $0.66 at 45, $0.33 at 150**, plus reviewer time, which no load test measured.

## Load tests, as run (2026-12-08 and 2026-12-09)

Phase A (a1–a5) ran on `rddefauw/cohort-005-project` with the load-test stub agent (`-c agent=load-stub`), which commits a fixed file and passes every review, so no Bedrock was used. Phase B (b1–b3) ran the 24 example Tickets on the same repo with real agents.

1. **a1, the merge race:** 10 Tickets in a burst, Autonomous (`load-test-a1.md`). Matches the simulation (Q4).
2. **a2, everything but the merge:** 100 Tickets, non-Autonomous, so each stops at ready-for-review (`load-test-a2.md`). It found the polling bug (Q1). After the fix, the 29 lost Tickets were relabelled, and all 100 reached ready-for-review with no failures.
3. **b1, real agents:** the 24 example Tickets in a burst, Autonomous, cap 10 (`load-test-b1.md`): see Q4, Q6 and Q8.
4. **b2, the merge lane with real agents:** the same 24 Tickets, cap 10 (`load-test-b2.md`, #21). 23 merged and 1 escalated, on a real conflict (Q4).
5. **a3, stage order and shorter Runs:** 100 Tickets, Autonomous, cap 10 (`load-test-a3.md`, #22–#24). All 100 merged, and writes peaked at 78 a minute (Q2, Q3, Q5). One lane Verify failed on a transient `fetch failed` in RunFinished (#31).
6. **b3, conflicts through the lane:** 24 Tickets with real agents, four of them conflicting on one file, cap 10 (`load-test-b3.md`, #30). 23 merged, all four conflicting ones included. The 24th, #533, was stranded: an agentd 502 failed its implement Run, and nothing retried it (#32, #33).
7. **a4, GitHub's real write limit:** 300 Tickets, Autonomous, cap 20, hourly write budget 3,000 (`load-test-a4.md`, #29). 299 merged, and 1,998 writes in the heaviest hour drew no pushback (Q2). One Ticket, #746, was stranded by a DynamoDB transaction conflict in RunFinished, which neither #31's retry nor #33's covered (#34, ADR-0015).
8. **a5, a regression test of #34 and ADR-0016 under contention:** 100 stub Tickets, cap 20, budget 3,000 (`load-test-a5.md`). All 100 merged in 48 minutes, with 0 failed, lost, escalated or failed-after-outcome Runs and 0 failed workflow executions, against 1 stranded Ticket in 300 in a4 before the fixes. Peak 20 Runs holding a slot and 33 waiting. 998 writes, with no 403 or 429.
9. **b4, b3's load again after #36–#38:** 24 Tickets with real agents, four of them conflicting on one file, cap 10, budget 450 (`load-test-b4.md`). All 24 merged, the last 20.6 minutes after the first was filed (b3: 23 of 24, 19.7 minutes). 4.2 Runs per merged Ticket, 3 reworks for the conflicts, 0 failed, stranded or escalated, 10.3 writes per Ticket. Bedrock cost $2.13, $0.089 per merged Ticket (`cost-per-change.md`).

The Bedrock invocations in a2's metrics aren't the factory's: they're account-wide figures for the model, and no factory Run called Bedrock.

## Verdicts per component

### Ticket tracker: GitHub Issues plus the DynamoDB Ledger

- **What broke:** intake, not claims. Polling with a fixed 5-minute lookback lost 29 of 100 Tickets when polls failed during a burst (Q1). Claims in the Ledger held throughout: no duplicate or racing Runs, and a3 and a4 averaged 4.0 Runs per merged Ticket.
- **At what scale:** a lost Ticket needed only a poll outage longer than the lookback, at any volume. Polling's cost caps the repos per installation instead: 180 requests an hour per busy repo, so about 23 busy repos at the default write budget and about 9 at a4's pace (`polling-cost.md`).
- **Built:** a poll cursor in the Ledger and a stalled-intake alarm (#20, ADR-0007), so an outage delays Tickets but loses none. Conditional polling (#35) makes idle repos free: 42 idle 304s in a row left `x-ratelimit-used` unchanged.
- **AWS service:** **SQS, behind a webhook Lambda,** removes the repo ceiling. It is built on a parked branch (#28), at the cost of a public endpoint. `polling-cost.md` says when to unpark it: a write budget raised toward a4's pace, more than about 20 busy repos in one organization, or intake under a minute. Keep the claim as a DynamoDB conditional write in either case.
- **Hypothesis ("a traditional tracker hits scale or concurrency problems; SQS or Kinesis may help"):** partly right. The tracker's API breaks first, as `aws-service-fit.md` predicted. SQS earns a place as the intake buffer once polling's repo ceiling binds. Kinesis has no role.

### Git host: GitHub

- **What broke:** nothing at the scale tested. There was no 403, 429 or `retry-after` in any load test, and the hourly rate limit never went below 1,262 remaining, in a4 (Q2). Reads were cheap: the per-repo snapshots meant each Run cost 2 git read requests and a delta fetch.
- **What binds first:** the write budget per App identity, by policy. GitHub documents 500 writes an hour, but a4 made 1,998 in its heaviest hour, at the pacer's 60 a minute, with no pushback. So GitHub's real ceiling is at least about 2,000 an hour for this App. The factory still budgets 450, by the owner's choice, because GitHub warns it may ban integrations that keep going while rate-limited (ADR-0011). With the merge lane a merged Ticket costs about 10 writes, so the budget holds the factory to about 45 Tickets an hour per App. It binds per identity, so adding repos doesn't help.
- **What binds next:** polling, per installation: about 23 busy repos at the default budget (see the tracker).
- **AWS service:** none removes the limit. The fix is factory design: one paced writer per App identity, writes budgeted at admission, fewer writes per Ticket, and possibly more than one App identity. Built (#27, ADR-0011) as a send-time reservation on one DynamoDB item per App, not an SQS FIFO queue: five write steps return what the core acts on at once (the PR number, a push's compare-and-swap), so a queue would have meant asynchronous callbacks through `runFinished`.
- **Hypothesis ("CodeCommit as a mirror for very busy factories"):** not needed. Mirrors help reads, and reads were never the problem. Writes are, and a mirror doesn't help writes.

### Merging (part of the git host and the orchestrator)

- **What broke:** this breaks first, and badly. One Autonomous repo merges about 6–7 PRs an hour with fast-forward-only merging. Above about 4 Tickets an hour, or with a burst of more than about 3 ready PRs, most Tickets escalate after churning through rework (Q4).
  - Live, bursts merged 3 of 10 Tickets (stub) and 3 of 24 (real agents), as the simulation predicted.
  - In the real-agent run, 66 of 69 reviews found `main` had moved.
- **At what scale:** per repo, so more repos help and a higher cap doesn't.
- **Built:** a per-repo merge lane in the Ledger (#21, ADR-0008), where a conflicting PR keeps its place (#30, ADR-0010). With real agents, 23 of 24 Tickets merged in b2 and in b3, against 3 in b1. b3 merged all four Tickets that conflict on one file, with no escalation. With the stub agent, a4 merged about 150 Tickets an hour on one repo.
- **AWS service:** none directly; this is merge policy. The lane could also be built on **SQS FIFO with the repo as the message group** (one final Verify in flight per repo) or on Step Functions **(inference)**. Batching ready PRs into one Verify, as merge queues do, raises throughput further. At much larger scale, the evidence (Anthropic, Cursor) points to testing after merge with automated revert instead of strict serialization.

### Orchestrator: Step Functions per Run, with a DynamoDB cap and queue

- **What broke:** nothing in the services. There were no Step Functions throttles or timeouts in 2,422 executions across the seven load tests. The cap was never exceeded, with up to 97 Runs waiting at cap 20 (a4). The 3 failed executions, one each in a3, b3 and a4, were the factory's own faults, below.
- **What stranded Tickets:** transient faults between steps, not capacity. At cap 10–20 these were a `fetch failed` in RunFinished (a3, #31), an agentd 502 just after a job started, with no retry of the failed Run (b3, #32, #33), and a DynamoDB transaction conflict on a queued Run's item, which every Lambda's slot transaction writes (a4, #34). Fault-injection tests found two more: a crash between Ledger writes could leave a Ticket with no Run (ADR-0016).
- **Built:** every step after a Run is safe to repeat, and transient GitHub and Lambda errors are retried (ADR-0014), as are Ledger transaction conflicts (ADR-0015). A failed Run is retried twice, then escalated (ADR-0012). A Run whose end failed after its outcome is finished again (ADR-0015). Every Run is queued in its Claim's write, and a Run's slot is freed only after its next Run is claimed, so the sweep alone can finish any half-done step (ADR-0016). a5 ran this at cap 20 with 100 Tickets: all merged, with no failed workflow and no Ticket stranded.
- **What hurt:** the policy. FIFO order started every new implement before any started Ticket's Verify or review (review queue wait p90 13 minutes at 100 Tickets). Stage order cut that to 4 s in a3 (#22, ADR-0009). The cap doesn't help the merge bottleneck. What helps is ordering work per repo and by stage, and admitting Runs against the GitHub write budget.
- **AWS service:** Step Functions Standard plus a small admission controller on DynamoDB remains right (`aws-service-fit.md` §5, pattern 1). Service limits are orders of magnitude away: 1,000,000 open executions and 300 starts a second.
- **Hypothesis ("an orchestrator should be YARN-like; Batch or Step Functions"):** partly right. The factory needs YARN's queueing and admission side: per-repo lanes, stage priority, and budgets for GitHub writes and Bedrock. It also needs a reconciler: under load, what stranded Tickets was a half-done step after a Run, and only the sweep over steps that are safe to repeat finishes every one. It doesn't need YARN's placement side. AWS Batch fair share isn't needed for one team; it becomes worth evaluating when several teams share the factory.

### Runner: Lambda MicroVMs

- **What broke:** nothing in the service. Runners started in 3 s at p50 and 7 s at worst in phase A, with no launch failures in about 2,450 Runs (Q5). In b3, agentd answered 502 for a job a second after it started, which failed the Run. A check now treats that as not seen yet for 30 s (#32).
- **What cost:** about 2 minutes of fixed overhead per Run, nearly all of it the workflow's 30-second wait between phases. That was the factory's, not the service's. Fixed (#23): a stub implement took about 14 s in a3, against about 129 s in a2.
- **What breaks first:** the account memory quota (about 1,000 concurrent 4 GB VMs) and the launch rate (5 a second by default, 20 requested). Both are far past where merging and GitHub writes bind.
- **Hypothesis ("Runner: AgentCore Runtime"):** not adopted. AgentCore microVMs can't run Docker, which the test repo needs. Lambda MicroVMs did everything the factory needed.

### Observability: CloudWatch

- **What was enough:** Lambda JSON logs and Logs Insights, plus two additions made for #19: Ledger timings (queue wait, Runner start) and a log entry for every GitHub request. Together they answered every question here and found the polling bug (Q7).
- **What was missing:** alarms. The poll failures that lost 29 Tickets were in the logs, and nothing alerted. Built since: the stalled-intake alarm (ADR-0007), the starved-queue alarm (ADR-0009) and the deferred-writes alarm (ADR-0011).
- **Built since:** an alarm on a stranded Ticket (#38, ADR-0017). The Ledger records a Ticket as idle in the write that releases its Claim, and the sweep reports one that has had no Run for 30 minutes after an outcome that called for one.
- **Built since (#43):** the failed-Run alarm no longer fires for a Run that `runFailed` finished again (ADR-0015), and does fire for one retried because its end failed again. The merge race and the write budget are metrics: merge outcomes per repo, for base moves per merge, and the last hour's writes against the budget. An alarm fires when the writes stay at 90% of the budget for 30 minutes. The merge race has no alarm, because the lane and its Run cap already handle it.
- **Still missing:** nothing found by these questions. There is no dashboard: base moves per merge is graphed in the console when needed.
- **What wasn't needed yet:** in-Run agent telemetry (the OTel collector planned in `aws-service-fit.md`). None of these questions needed it, and it would matter for agent behaviour and cost per step, not for scale.
- **Hypothesis ("Observability: AgentCore Observability"):** not used, and not needed for these questions. CloudWatch did the job.

### Models: Bedrock

- **What broke:** nothing. There were no throttles in 808 invocations at 10 concurrent agents, using about 0.1% of the Opus quota (Q6).
- **Note:** the test Tickets were small. A real backlog uses more tokens per Run, but Bedrock still binds well after merging and GitHub writes do.

## Limits of this evidence

- **One test repo with small Tickets, at cap 10–20.** The per-repo numbers are measured. Multi-repo behaviour isn't: the factory-wide figures (GitHub writes across 50 repos, polling's repo ceiling, Bedrock at 100 concurrent) are projected from the simulation and `polling-cost.md`. The simulation matched every live result it was checked against. Multi-repo behaviour is now measurable but not yet measured: one deployment can serve a list of repos, and the load report counts Tickets, merges, slots and GitHub writes per repo (#40, ADR-0018). Measuring it needs several test repos with the App installed.
- **GitHub's real write ceiling above about 2,000 an hour is unmeasured.** a4 drew no pushback at 1,998 writes an hour, but one repo's merge lane couldn't push harder. Finding it needs more repos, or a pacer faster than 1 s. The limit's scope (per App or per installation) and which writes count are still unknown.
- **Two facts about conditional polling are unconfirmed:** whether a 304 costs secondary-limit points, and whether an ETag survives an installation token rotation. If it doesn't, a listing pays about 3 requests an hour per repo, not 0 (`polling-cost.md` §5).
- **Conflicts were tested at small scale.** b2 and b3 each had four Tickets on one file. Several conflicting groups at once are simulated only (`lane-conflict-results.md`).
- **Crash safety is tested, not yet measured live.** ADR-0016's windows were found and closed by fault-injection tests. a5 (cap 20) stranded nothing, but no crash happened during it, and the Ledger doesn't log conflict retries, so a5 shows the new claim path holds under contention, not that recovery from a crash works live.
- **The human side wasn't measured.** In practice, the review queue for non-Autonomous repos and for Tickets that need a human merge may bind before anything here.
