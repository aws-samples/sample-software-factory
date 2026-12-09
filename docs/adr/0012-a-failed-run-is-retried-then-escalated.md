# A Run that fails or is lost is retried on its own Triggers, then escalated

In load test b3 (`docs/research/load-test-b3.md`), Ticket #533's implement Run failed. The core recorded `failed` and released the Claim, and nothing else happened. The Ticket kept its `agent:implement` label for over an hour, with no Run, no comment and no Escalation. The same held for any Run that ended `failed` or `heartbeat-lost` with no Trigger coalesced behind it. Only the merge lane's Verify was retried, by the lane (ADR-0010).

Now a Run that ends without finishing is retried, a couple of times, and then its Ticket goes to a human (#33):

- **A retry is a Trigger.** When `runFailed` or the sweep ends a Run, the core claims a **retry Trigger** for the same Task. It carries what the Run's Triggers asked for: the PR, the head, a Verify's summary, a PR comment or explore's findings. Where two say the same thing, the newer wins. Its ID is `retry:<runId>`, so however often a Run's end is reported, the Run is retried once. It never resets the Run count.
- **Retries are counted on the Trigger, in the Ledger.** The retry Trigger carries its number (`retry: 1`, `2`, …), one past the failed Run's. The Ledger keeps it with the Run, so a core Lambda that restarts between failures counts on. A Run with any fresh Trigger among its own (a label, a Handoff, a PR comment) isn't a retry: it acts on new intent, and its own failures count from 1.
- **Retries go through the Run caps.** A retry is claimed and started like any Run, so it counts toward the Ticket's Run cap, or toward the merge lane's when every Trigger of the failed Run was one the lane caused. The cap that is reached first escalates.
- **After 2 retries, the Ticket is escalated.** The third retry is claimed but never starts. The core records it `escalated`, labels the Ticket `ready-for-human` and comments once that the Run failed 3 times in a row and that a Task label brings it back. A PR it had in a merge lane leaves the lane, as with any Escalation. `maxRunRetries` in the core's options sets the number; 0 escalates on the first failure.
- **Newer Triggers win.** If Triggers were coalesced while the failed Run ran, the follow-up Run acts on them and the failed Run isn't retried, since its Triggers are stale.
- **The lane's Verify keeps its own retry.** A lane Verify Run that fails gives up the turn and keeps its place, and the lane runs it again, under the lane's Run cap (ADR-0010). The core doesn't also retry it.
- **A failure reported after a Run finished retries nothing.** A retry is claimed only if the Run's record says `failed` or `heartbeat-lost`. A Run whose record has a finished outcome is finished again instead, and it is retried only if that fails too (ADR-0015).

## Write budget

A retry of explore or implement isn't new work. Its Ticket was admitted already, so admission doesn't hold it back (ADR-0011). It reserves the writes its Task needs to merge, the same as the failed Run did. The failed Run's reservation ended with its slot, so nothing is counted twice. A failed Run wrote nothing to GitHub, except a Verify's human-merge label, which its retry sets again.

## Observability

- The failed-Run and stuck-Run alarms already fire on every `failed` and `heartbeat-lost` outcome (#14). No new alarm is added. An Escalation now leaves the label and comment a human would look for.
- The load report lists **stranded** Tickets: those not merged whose last recorded Run ended `failed` or `heartbeat-lost`, with no retry or Escalation after it. Since ADR-0015 it also lists a Ticket whose last Run's workflow failed after its outcome was recorded. After this change, a stranded Ticket means the retry was lost. Since ADR-0016, a crash between releasing the Run and claiming its retry no longer causes this.

## Consequences

- A transient Runner failure, such as a MicroVM that never starts or an agentd error (#32), costs a Run, not a Ticket.
- A Run that fails for good costs 3 Runs and up to 3 Runner starts before a human sees it. With the Run cap at 10, a Ticket can still reach the cap first.
- The retry Trigger merges the failed Run's Triggers into one. If two of them carried a PR comment, only the newer one's text reaches the retry.
- If a Trigger is claimed for the Ticket in the moment between the failed Run's release and its retry's claim (a poll racing the failure), the retry is coalesced behind that Run and runs after it, on the old Triggers. It is rare and costs one Run.
- The retry is claimed after the failed Run's Claim is released, in the same invocation. If the core crashes between the two, the Run workflow repeats `runFailed`. The record still says `failed`, so the repeat claims the retry. The sweep's `heartbeat-lost` has no such repeat, so a sweep that crashed there used to leave the Ticket stranded. Since ADR-0016, the failed Run's slot is freed only after its retry is claimed, so the next sweep finds the Run again and claims the retry.

## Considered Options

- **Retry in the Run workflow, before `runFailed`:** Step Functions can retry a failing step. But a Runner that never sends heartbeats is caught by the sweep, not the workflow. A workflow retry also reuses the same Run, so the Ledger couldn't tell a retry from the first try, and the Run caps wouldn't count it.
- **Escalate on the first failure:** simplest, but most failures seen so far were transient (#32, b3's #533), so a human would get Tickets the factory could finish.
- **An alarm on a Ticket with a Task label and no Run for N minutes:** catches every strand, whatever the cause. But the core doesn't track labels, so it would need a GitHub read per Ticket per sweep. The load report's check costs nothing and covers load tests. It is the place to start if strands show up again in production.
