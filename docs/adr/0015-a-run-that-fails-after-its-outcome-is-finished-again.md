# A Run that fails after its outcome is recorded is finished again, and Ledger conflicts are retried

In load test a4 (`docs/research/load-test-a4.md`), Ticket #746's implement Run pushed `agent/746`, opened draft PR #842 and recorded `pr-opened`. Then RunFinished threw `TransactionConflictException: Transaction is ongoing for the item`. The core's log shows where: `acquireSlot` in `startQueued`, as the Run's end handed its freed slot to a queued Run. A queued Run's queue item is written by every core Lambda that tries to start it, and at cap 20 with 97 Runs waiting, another Lambda's slot transaction held that item. The SDK made 1 attempt: it doesn't retry `TransactionConflictException`. The error matched none of RunFinished's retriers (ADR-0014), so the workflow went to runFailed, which saw `pr-opened`, released the Claim and stopped. It raised no Verify Handoff, no retry (ADR-0012 retries only `failed` and `heartbeat-lost`) and no Escalation. The report's **Stranded** line missed the Ticket too (#34).

## Ledger conflicts are retried in the adapter

The DynamoDB Ledger retries a write that met another transaction: a single-item write rejected with `TransactionConflictException`, and a transaction cancelled with a `TransactionConflict` reason and no failed condition. It tries 8 times, with full jitter over 25 ms doubling to at most 1 s: at most about 2.6 s, 1.3 s on average. Before this, transactions alone were retried, 21 times, 10 ms more each time.

- **The SDK retries neither.** Neither is in its throttling or transient lists, and neither carries `$retryable`. a4's error shows `attempts: 1`. So there is one retrier.
- **A condition that failed is never retried**, alone or next to a conflict. It is an answer, and the callers act on it.
- **Resending is safe.** Both errors mean DynamoDB rejected the whole request, so nothing was applied, and a resend can't apply it twice or fail its own condition. The ambiguous case is a timeout or a reset the SDK retries itself. Transactions are safe there: the SDK fills in `ClientRequestToken`, so a resent transaction that already committed succeeds without applying again. For conditional single-item writes, a resend that fails its condition is already read as "done": `recordOutcome` keeps the first outcome, `release` and `setMergeTurnRun` ignore it, and so does the queue write. Three resends still land wrong, harmlessly. A heartbeat can miss the Runner's start time. `reserveWrite` can reserve one write twice, which makes the budget stricter. The queue sequence can skip a number.
- **A Run that found every slot taken is queued only if it holds no slot.** This is the write a4 lost. It was a Put, conditional only on the queue item being absent. When another Lambda's transaction had just given the Run its slot and deleted its queue item, the Put could queue a running Run. It is now the same transaction `enqueue` uses: a check that the slot item is absent, and the Put.

## runFailed finishes what a recorded outcome implies

When runFailed finds a Run whose record already has a finished outcome (anything but `failed` and `heartbeat-lost`), it runs runFinished again (option c in #34). ADR-0014 already makes runFinished safe to repeat at every step, and the Runner's results outlive it in the Run's artifacts, so the repeat works after the Runner is terminated. If the repeat fails too, the Run is retried as a new Run, as a failed one would be (ADR-0012). A lane Verify whose turn is over is retried too, as an ordinary Verify. Either way, the Ticket gets a Run. The sweep does the same for a Run it reclaims with a finished outcome recorded. That happens when the failure came before the Run freed its slot and runFailed never ran.

Two gaps that let a Run be Claimed but never started are closed as well:

- **A Claimed Run whose slot request throws is queued.** Before, it held its Ticket's Claim but had no slot and no place in the queue, so nothing ever started it. A repeat found its Trigger claimed and started nothing. Now it is queued, and it starts as slots free up. The same holds when the lane can't mark its turn with the Verify Run it just claimed. Since ADR-0016, every Run is queued at its Claim, so this also holds when the core crashes.
- **A lane Verify with no outcome recorded is an ordinary Verify.** Every turn ends after its Run's outcome is recorded, so a lane Verify with none never held a turn: its Trigger was coalesced behind another Run, or the lane lost the turn before marking it. Before, such a Run counted as a repeat of a lane Verify whose turn had ended. It freed itself and started nothing, so its PR, already out of the lane, was stranded. Now its passing Verify hands off to review, and the review brings the PR back to the lane.

## Observability

- **The log.** runFailed and the sweep log one `run-failed-after-outcome` entry per Run they find this way, with its outcome, who found it (`runFailed` or `sweep`), and whether finishing it again worked (`finished`) or it was retried instead, with the error.
- **The alarm.** The FailedRunAlarm already counts these Runs. Every runFailed leads the workflow to its `RunFailed` Fail state, which counts in `ExecutionsFailed` (asserted in `test/infra/synth.test.ts`), whether the Run then recovers or not. No metric filter or alarm is added. Since #43, the alarm subtracts the Runs runFailed finished again, and counts the Runs retried because finishing again failed (doc 07).
- **The report.** The load report counts these Runs in a **failed after outcome** column. Its **Stranded** line also covers a Ticket that isn't merged and whose last Run is one of them, with no Run after it.

## Consequences

- a4's Ticket #746 would have had its Verify. The conflict would most likely have been retried away in the adapter. If not, runFailed would have raised the Handoff.
- A recovered Run still sets off the FailedRunAlarm. Conflicts are now retried, so this should be rare. If it isn't, the `finished` field tells a recovery from a retry. #43 fixed this: the alarm now reads `finished`.
- Running runFinished again can repeat its GitHub writes, as ADR-0014 describes: a second check run, review or comment, or a lost status comment. Escalations repeat their comment too: an explore Run that escalated, or a refused push or fast-forward.
- After a failure, the lane may need extra Runs: an extra Verify and review for the next PR when the lane couldn't note main merged into it, or couldn't mark its turn. Slower, never wrong (`test/core/run-failed-after-outcome.test.ts`).
- A core that crashes between a Claim and its slot request, rather than throwing, used to leave the Run Claimed and never started, with nothing to find it. ADR-0016 closes this: every Run is queued in the same transaction as its Claim, which replaces queueing a Run whose slot request throws.

## Considered Options

- **(a) Raise the implied Handoff in runFailed.** It's idempotent, because Handoff IDs derive from the Run. But every outcome implies something different: a Verify needs the PR head, a rework needs the check's summary or the review's findings, implement needs explore's findings, and a lane Verify needs its turn ended and the lane moved on. That would rebuild runFinished from parts, from data the Ledger doesn't keep.
- **(b) Retry the Run, as for `failed`.** Simple, but it throws away finished work. An implement retry runs the agent again on a branch that already has its commits, which costs a Runner and Bedrock. A merged lane Verify would be verified again.
- **Retry `States.ALL` on RunFinished in the workflow.** It would catch the conflict, but ADR-0014 rejected it for logic errors. It also wouldn't help a failure the workflow never sees, such as a sweep.
