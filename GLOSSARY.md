# Software Factory

An AI coding software factory: humans file Tickets, and the factory carries out the work as unattended agent Runs on AWS.

## Language

**Ticket**:
An item in the ticket tracker that records a human's intent for the factory.
_Avoid_: Issue, work item

**Task**:
A kind of work the factory knows how to do, such as explore, implement, review, rework, decompose, ratchet or retro.
_Avoid_: Job, step (for a kind of work)

**Verify**:
A Task that runs a repo's checks against a PR's commits with no agent present, producing the result the factory trusts for merging.
_Avoid_: CI (for the factory's own gate), test run

**Check recipe**:
The repo-owned definition of the checks Verify runs, always read from the base branch, never from the PR under test.
_Avoid_: CI config, test script

**Independent check**:
A check run that another system posts on a PR's commits, such as a GitHub Actions job, which a repo's registry entry can require before the factory merges (ADR-0019). It counts only from the GitHub App the entry names, on the exact commit the factory fast-forwards `main` to, so neither the factory's App nor a Runner can satisfy it.
_Avoid_: CI (unqualified), status check

**Protected path**:
A path in a Target repo that decides what Verify runs, such as `.factory/**`, `package.json` or test config. A PR that changes one needs a human merge, even on an Autonomous repo. Set per repo in the factory's registry.
_Avoid_: CODEOWNERS path, locked file

**Target repo**:
A GitHub repo registered with the factory, which the factory files PRs against.
_Avoid_: Customer repo, managed repo

**Autonomous**:
Describes a repo whose PRs the factory may merge without a human, once Verify and review pass.
_Avoid_: Auto-merge repo, unattended

**Trigger**:
An event that asks the factory to start a Run of a Task, such as a label change on a Ticket or a clock tick.

**Poll cursor**:
The point in time the factory's next poll reads GitHub activity from. It moves forward only past activity the factory has handled, so nothing filed during an outage is lost (ADR-0007).
_Avoid_: Lookback, watermark

**Run**:
One execution of a Task for a Ticket, from start to finish, without waiting on a human.
_Avoid_: Job, execution, session

**Claim**:
The factory's exclusive right to run on a Ticket. A Ticket has at most one active Run, and Triggers that arrive meanwhile are coalesced into a single follow-up Run. A Claimed Run is queued in the same write that claims it, so until it ends, it is either queued or holding a slot (ADR-0016).
_Avoid_: Lock, lease

**Merge lane**:
A repo's queue of PRs that passed review and wait for the factory to merge them, one at a time. When a PR's turn comes, the factory merges `main` into its branch and runs one Verify, then fast-forwards `main` (ADR-0008).
_Avoid_: Merge queue (GitHub's feature), merge train

**Lane round**:
The rework, Verify and review a PR goes through when its merge in the merge lane conflicts or its lane Verify fails. The PR keeps its place in the lane meanwhile, and the round's Runs count toward the lane's own Run cap, not the Ticket's (ADR-0010).
_Avoid_: Re-queue, retry

**Stage order**:
The order freed slots go to queued Runs: the Run furthest along its Ticket first (the merge lane's Verify, then review, a Ticket's Verify, rework, and last explore and implement), oldest queued first within a stage (ADR-0009).
_Avoid_: Priority queue, FIFO (the order it replaced)

**Write budget**:
The GitHub writes the factory lets itself make in any 60 minutes, per GitHub App: 450 by default, under GitHub's documented 500. The Ledger counts writes as they are sent (ADR-0011).
_Avoid_: Rate limit (that is GitHub's), quota

**Paced writer**:
The wrapper every GitHub write from the core goes through. It reserves a send time in the Ledger so writes from all Lambdas go out 1 s apart, and if GitHub pushes back, it holds every writer until the time GitHub gives (ADR-0011).
_Avoid_: Throttle, rate limiter

**Admission**:
Letting a new Ticket's first Run (explore or implement) start. A Run is admitted only while the hour's Write budget can cover its writes and the writes every Ticket already under way still needs to merge. Later stages are never held back (ADR-0011).
_Avoid_: Throttling, backpressure

**Deferred write**:
The first GitHub write of a Run's end that the Paced writer refused, because it would wait too long, the Write budget was spent, or GitHub pushed back. Nothing has been written or recorded yet, so the Run workflow repeats the Run's end later (ADR-0011).
_Avoid_: Dropped write, failed write

**Stale Run**:
A Run whose work couldn't be pushed because its branch moved while it ran. Its work is kept, and a follow-up Run continues from the new branch tip.

**Handoff**:
A Trigger the factory raises itself when a Run ends, starting the next Run in a chain.
_Avoid_: Label hop, chaining label

**Retry**:
A Run the factory starts again, as a new Run of the same Task on the same Triggers, after one that ended failed or lost its heartbeat, or whose end failed after its outcome was recorded and failed again when run a second time (ADR-0015). Nothing newer was asked of the Ticket meanwhile. It counts toward the Run caps, and after 2 retries the Ticket is escalated instead (ADR-0012). The merge lane retries its own Verify (ADR-0010). The Run workflow repeating a step, such as runFinished after a deferred write or a transient error, is not a Retry: it is the same Run (ADR-0011, ADR-0014).
_Avoid_: Rerun, re-queue

**Escalation**:
The factory stopping work on a Ticket and handing it to a human, for example when a cap on Runs or spend is reached.
_Avoid_: Blocked, failure

**Runner**:
The disposable, isolated environment a Run executes in.
_Avoid_: Sandbox (except when talking about isolation), worker
