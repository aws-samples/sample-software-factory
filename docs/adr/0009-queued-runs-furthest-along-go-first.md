# A freed slot goes to the queued Run furthest along its Ticket, and an alarm watches the new work that waits

When every slot was taken, queued Runs got freed slots oldest first. In a burst, that started every queued implement before any Ticket's Verify or review. Tickets then finished in one late wave, and each repo's merge lane sat idle at the start. Load test a2 (#19) showed it, with review waiting 13 minutes at p90 behind new implements.

Now a freed slot goes to the queued Run furthest along its Ticket. This is the **stage order** (`queueOrder: "stage"`), and it is the core's default:

1. the merge lane's Verify, because it holds its repo's turn (ADR-0008);
2. review;
3. a Ticket's own Verify;
4. rework;
5. explore and implement.

Within a stage, the oldest queued Run goes first. A Run whose repo is at its share is still skipped, as before. `fifo` stays as an option, so the simulation can compare the two.

New work now waits while Tickets already under way have work queued. So each sweep logs the oldest queued Run's wait for each Task that has Runs queued. The **starved-queue alarm** fires when a queued implement or explore Run has waited over 60 minutes.

## Why 60 minutes

In the simulation (`docs/research/scheduling-results.md`), every steady arrival rate the factory keeps up with kept the longest implement wait under 45 minutes. Bursts of 24 Tickets on one repo stayed under 30 minutes. The wait went past an hour only in bursts of 50 or more Tickets on one repo (70 to 176 minutes), and when Tickets arrived faster than the factory could finish them (100 minutes at 60 an hour on 3 repos with agent-like failure rates). A new Ticket that waits an hour before any agent touches it is worth a human's look. A longer threshold would hide steady overload until the backlog was hours deep.

## Consequences

- In the simulation, bursts finish sooner, with no extra capacity. On one repo, filed-to-merged p50 drops 26–41% and the last merge comes 10–28% sooner. In a burst on 3 repos, p50 drops 39–51%. The first merge comes after about 8 minutes instead of 16–51. Steady arrivals that never fill the slots are unchanged. Where they do fill them (40–60 Tickets an hour), p50 drops 11–45%.
- New work pays for it. The longest implement wait in a 100-Ticket burst on one repo grows from 34 minutes to 86, or 162 with agent-like failure rates. Starvation is bounded: a Ticket's later stages run out once it merges or reaches its Run cap. But a long enough burst still holds new Tickets back, and the alarm says so.
- Load tests of 50 or more Tickets on one repo will fire the alarm. That's expected: they are past what one repo's merge lane can absorb in an hour. The alarm clears on its own once the burst drains.
- `docs/research/sim-results.md` was generated under the old order and is left as it is. Rerunning `scripts/sim/sweep.ts` now uses the stage order and gives somewhat different numbers.
- The order costs nothing to run: the Ledger already lists the queue, and the core sorts it in memory. The sweep reads the queue once more, every 5 minutes.

## Considered Options

- **Keep fifo:** it's fair to new work and never starves it, but every burst finishes late, and the merge lane idles at the start.
- **Oldest Ticket first (`age`), or stage then oldest Ticket (`stage-age`):** measured in commit 917fcf3. Both came within a few percent of stage in every scenario. A Run's record doesn't carry the Ticket's age, so they would need a Ledger change for no gain.
- **Ageing (raise a queued Run's priority the longer it waits):** it bounds starvation in the scheduler instead of alarming on it. We will add it if the alarm fires outside load tests.
