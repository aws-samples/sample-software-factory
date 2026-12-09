# The sweep reports stranded Tickets from idle records the Ledger keeps at release

ADR-0012 to ADR-0016 close every way the factory was seen, or found by fault injection, to leave a Ticket with work left and no Run. Nothing in production checked that they hold. A stranded Ticket kept its Task label, no alarm fired, and only a load report found it, after the fact (#33, #34). A bug that strands a Ticket in a new way would be just as silent (#38).

## Decision

**The Ledger records a Ticket as idle in the write that releases its Claim.** `release(runId, now)` frees the Claim and puts an `IDLE` / `<repo>#<ticket>` item, naming the Run and the time, in one transaction. Every Claim of the Ticket (a new Run from `claim`, or `claimFollowUp`) deletes that item in its own transaction. So a Ticket has an idle record exactly when it has no Claim, and no crash can separate the two.

**Each sweep checks the idle records.** For each, it reads the released Run's outcome:

- **Settled:** `merged`, `ready-for-review`, `escalated`, `merge-refused` or `push-refused`. The Ticket merged or waits on a human, so the sweep forgets the record, conditional on it still naming that Run.
- **In the merge lane:** the Ticket has an entry in its repo's lane, in any state. The lane owns it, and the sweep already keeps lanes moving.
- **Otherwise,** once idle for `STRANDED_AFTER_MS` (30 minutes), it is **stranded**. Its outcome called for another Run (`pr-opened` for a Verify, `changes-requested` for a rework, and so on), or it recorded none, and no Run came. The sweep logs a `stranded-ticket` entry, and `StrandedTicketAlarm` fires on any.

The sweep only reports. A Handoff is claimed before its Run's slot is freed, and the sweep finishes a crash in between within a heartbeat timeout (ADR-0016), so a Ticket idle this long has met a bug the factory has no recovery for. Guessing at a retry would hide the bug. Each sweep reports the Ticket again until a human starts it again, for example by applying a Task label, which claims it and so removes the record.

## Alternatives considered

- **Check GitHub instead:** list open Tickets with a Task label and look each one up in the Ledger. This would also catch a Ticket the Ledger never claimed, but the intake alarms already cover that (ADR-0007, #37). It would cost listing requests on every check, against polling's per-installation budget (findings row 5). And a label alone doesn't say whether a Ticket waits on a human. Tickets that merged, wait for a human merge, or were escalated keep their labels, so every check would need the Ledger's outcome anyway.
- **Scan the Ledger for Tickets with no Claim:** Ticket items each have their own partition, so this needs a table scan every sweep, and the table grows with every Trigger and Run. The idle partition holds only Tickets with no Claim that haven't settled, because settled ones are forgotten.
- **Write the idle record outside the release:** a crash between the two writes is exactly the kind of window this check exists to catch.

## Consequences

- `LedgerPort.release` takes the time, and the port gains `listIdleTickets` and `forgetIdleTicket`. The shared Ledger contract covers them, and it passes on DynamoDB Local as well as on the fake.
- On DynamoDB, `release` becomes a 2-item transaction instead of a single conditional update. A Claim's transaction grows from 4 items to 5, and a follow-up's from 3 to 4, each with an unconditional delete of the `IDLE` item. That is one more write unit per Claim and per release.
- Each sweep queries the `IDLE` partition and reads one Run record per item. Settled Tickets are forgotten, so the partition holds Tickets that are idle in a lane, briefly between Runs, or stranded.
- Tickets whose Claim was released before this was deployed have no idle record, so the check can't see them. The load report still finds those.
