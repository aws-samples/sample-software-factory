# A Claimed Run is queued in its Claim's write, and a Run's slot is freed only after its next Run is claimed

Since #33 and #34, a core that *throws* between two Ledger writes is handled. ADR-0012 retries a failed Run, and ADR-0015 finishes a Run whose end failed after its outcome was recorded. A core that *crashes* between two writes isn't handled: a Lambda timeout, running out of memory, or a killed instance. Nothing else runs in that invocation, and two such crashes stranded a Ticket for good:

1. **Between a Claim and its slot request or queueing.** The Run held the Ticket's Claim, but it had no slot and no place in the queue, so nothing would ever start it. A repeat found its Trigger claimed and started nothing. ADR-0015 left this open.
2. **In the sweep, between freeing a lost (`heartbeat-lost`) Run and claiming its `retry:<runId>` Trigger.** The Ticket had no Claim and no Trigger. A crashed `runFailed` is repeated by the Run workflow, but nothing repeats the sweep's work for a Run it has already freed. ADR-0012 left this open.

`test/core/crash-safety.test.ts` crashes the Ledger at each call in turn during a poll, a sweep, `runFailed`, an implement Run's end, a review that sends its PR to the merge lane, and a lane Verify's merge. It then builds a fresh core on the same Ledger state and lets the poll, the sweep and the Run workflow carry on. Every Ticket ends merged or escalated.

## A Claimed Run is queued in its Claim's write

`claim` and `claimFollowUp` write the new Run's queue item in the same atomic write that takes the Claim. `acquireSlot` already takes a Run out of the queue in the write that gives it a slot. So a Claimed Run is always queued, holding a slot, or ended, and a crash after the Claim leaves it in the queue:

- **The sweep hands out free slots.** It calls `startQueued` on every run, not only when admission is on, because a factory with nothing running has no Run ending that would start a queued Run.
- **A queued Run that must escalate is escalated by `startQueued`.** If the core crashed after claiming a Run over a Run cap, or out of retries, nobody else would escalate it. Escalation now takes the Run out of the queue as its last step, after the label and comment. A crash before that step leaves the Run queued, so the next `startQueued` escalates it again. A repeat can post a second comment, but a human is always told.
- **`queuedIfFailing` is gone.** It queued a Run whose slot request threw (#34). A Run is now queued from its Claim, so there is nothing to catch.
- **The queue keeps claim order.** A poll claims all its Triggers at one time, so the DynamoDB Ledger takes the queue sequence number before the Claim's transaction, as `acquireSlot` did before. A claim that only coalesces or drops a Trigger takes none.

On DynamoDB, the Claim's transaction grows from 3 items to 4 (TRIGGER, TICKET, RUN, QUEUE), and a follow-up's from 2 to 3. The limit is 100 items, with no two operations on the same item. The QUEUE item is new to each transaction, and its key is the new Run's ID. The slot counters aren't touched at Claim time. They move only in `acquireSlot` and `releaseSlot`, as before. Each Run now costs one queue sequence write more, including a Run that starts at once. `releaseSlot` decrements the counters with `ADD` instead of `SET held = held - 1`. Escalation now calls `releaseSlot` for a Run that holds no slot, and on a table where no Run ever took a slot, the old expression failed validation even though the transaction would have been cancelled anyway.

## A Run's slot is freed only after its next Run is claimed

The sweep finds a lost Run by its slot (`listRunning`). `freeClaimAndSlot` used to free the Claim, free the slot, and only then claim the follow-up, Handoff or retry. Now it frees the Claim, claims the next Runs, and only then frees the slot:

1. Release the Claim.
2. Claim the follow-up, if Triggers were coalesced, and then the Handoff, or the retry when no follow-up was claimed. They are queued (above).
3. Free the slot.
4. Give free slots to the queue, leaving out the Runs claimed in step 2, then start those Runs.

A crash before step 3 leaves the Run holding its slot. The sweep finds it once its heartbeat times out and ends it again. Each step is safe to repeat: `release` ignores a Claim that's gone, a Handoff or retry ID is claimed once, and a finished Run's end is run again (ADR-0014, ADR-0015). A crash after step 3 leaves the next Runs queued. This holds on every path that frees a Run (`runFinished`, `runFailed`, the sweep), so the sweep alone recovers any of them. The Run workflow's `runFailed` isn't needed for recovery.

The Ticket's next Runs still come after the queued Runs, in the same order as before. Admission counts the writes the Handoff or retry still needs once, as before (ADR-0011).

## Consequences

- A crash costs at most a heartbeat timeout (5 minutes) and a sweep (every 5 minutes) before the Ticket moves again. When other Runs end in the meantime, they start a queued Run sooner.
- **A repeat after a crash can cost a Run.** If the crash came after a follow-up was claimed in step 2, the sweep's repeat finds no follow-up to claim and claims the retry. The retry is coalesced behind the follow-up and runs after it, on the old Triggers. ADR-0012 already accepts this outcome for a poll that races a failure.
- **Two escalations can race.** Another core's `startQueued` can see a Run over a cap in the moment between its Claim and its own core escalating it. Then both escalate it, and the Ticket gets the comment twice. The outcome is recorded once.
- **Another core can start a Run that was just claimed.** It is a queued Run with a free slot. The claiming core's `acquireSlot` then answers `held` and starts nothing. A lane Verify can start this way before its turn is marked with it. The marking follows within milliseconds, long before the Run ends.
- Each sweep reads the queue twice: once to start Runs and once for the queue-age report. On DynamoDB, that is one query and one read per queued Run each time.
- A Run claimed before this change has no queue item. If its core crashed between the Claim and its slot request, it stays stranded. Only a Run claimed in the moments around the deploy can be in that state.

## Considered Options

- **Make the release and the retry claim one transaction.** A new Ledger operation would move the Ticket's Claim from the lost Run to a follow-up or a retry in one write. It would need to decide between the follow-up and the retry inside the transaction, from coalesced Triggers it had just read, and so duplicate `claim`'s logic in both Ledgers. It would also add a port operation. Freeing the slot last needs no new operation, because the sweep's own index is what finds the Run again.
- **Find orphans in the sweep.** A CLAIMS index, written with each Claim and deleted with each release, would let the sweep find a Run that is Claimed but has no slot and no queue entry, once its core must be gone (longer than a Lambda timeout). That is one more item in every Claim and every release, a new port operation, and a timing threshold. Queueing at the Claim gives the same guarantee with none of these. For the sweep's window, an index of lost Runs would duplicate what the slot already records.
- **Have the Run workflow's `runFailed` cover it.** The workflow does repeat a crashed `runFinished` through `runFailed`, but the sweep and the poll have no workflow behind them.
