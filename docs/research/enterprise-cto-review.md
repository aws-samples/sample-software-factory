# Software factory review from an enterprise CTO perspective

**Decision. Approve a one-repository pilot that opens draft pull requests under existing CI and human approvals. Defer autonomous merges and a fleet rollout.** Use a low-sensitivity internal service with a real backlog. This review covers commit `f5ac6cd`.

**Since this review (2026-12-09):** both code defects it found are fixed and tested. Review now checks out exactly the commit Verify passed (#36). The poll cap counts only new claims, and a new alarm fires when polls keep finishing without catching up (#37). The other blockers stand: Verify's evidence still comes from inside the VM, and fleet scale and full cost are still unmeasured.

## What the experiments show

| Test | Result | What it supports |
| --- | --- | --- |
| Real agents before the merge lane | 3 of 24 tickets merged. The base branch had moved in 66 of 69 review outcomes. | Concurrent work on one repository was spending runs doing rework. [Baseline](load-test-b1.md) |
| Real agents with the merge lane and conflict handling | 23 of 24 merged, including all four tickets that changed the same file. One ticket was stranded after a runner error. | Ordering merges and retesting against the updated base reduced rework on this workload. [Load test b3](load-test-b3.md) · [Findings](findings.md#load-tests-as-run-2026-12-08-and-2026-12-09) |
| Stub agents after the recovery fixes | 100 of 100 merged in 48 minutes, with 20 concurrent runs and a configured budget of 3,000 GitHub writes per hour. | The orchestration completed this burst on one repository. [Load test a5](load-test-a5.md) |

At the scale tested, merge contention and failures between runs mattered more than runner capacity. The test tickets were mainly small helpers. Code quality, reviewer effort, and throughput across multiple repositories still need to be measured. [Security design](../design/06-security.md) · [Example tickets](../../scripts/load/phase-b.example.json) · [Evidence limits](findings.md#limits-of-this-evidence)

Keep what the evidence supports: GitHub credentials outside the runner, the per-repository merge ordering, and DynamoDB and Step Functions for coordination and execution.

## What would block expansion

### The merge gate needs independent evidence

Verify trusts an exit status reported by `agentd` inside the same Docker-capable VM that executes the PR's code. The security design acknowledges that code in the VM could forge that status, and accepts it because "the human-merge rule and review are the real gate." I also reproduced a separate commit mismatch with a fake backend. When the branch tip differs from the verified SHA, the review runner checks out the newer tip and its prompt tells the agent to diff `HEAD`. The factory then posts the verdict against the earlier verified SHA, and the merge lands that SHA, so the merged commit may not be the one reviewed. This happens when someone pushes to the ticket's branch between Verify and review. It weakens the same review gate the accepted risk relies on. Pin review to the exact commit, and require independently controlled CI through GitHub branch protection before enabling autonomous merges. [Accepted security risks](../design/06-security.md#accepted-residual-risks) · [Runner checkout](../../src/adapters/microvm/microvm-runner.ts#L284) · [Review prompt](../../src/adapters/microvm/prompts.ts#L81) · [Review callback](../../src/core/factory-core.ts#L548)

### Intake can stall while its alarm stays green

I fed the real core 201 events with the same timestamp using the in-memory GitHub and Ledger. Three polls completed, but only 200 tickets were claimed and the cursor remained on the same timestamp. The first 200 events consume the next poll's batch before it reaches the unseen event. The stalled-intake alarm counts completed polls, so it would miss this. It needs at least 201 events at one timestamp, which GitHub reports to the second: a bulk relabel or a scripted burst could do it, but normal traffic won't. Fix cursor progress across timestamp ties, monitor the age of unclaimed work, and verify that an outage and replay leave every eligible ticket claimed or visible to an operator. [Poll loop](../../src/core/factory-core.ts#L369) · [Alarm](../../infra/operational-alarms.ts#L156)

### Fleet scale and full cost remain unmeasured

The CDK deployment accepts one target repository. Each run also fetches Git history for `main` and the working branch into a fresh bare repository inside the core Lambda. Only the bundle sent to the runner is cut as a delta. Benchmark that upstream fetch on a representative large repository and measure performance across several busy repositories before sizing a shared deployment. The default budget of 450 GitHub writes per hour implies about 45 tickets per hour at the observed 10 writes per ticket. That budget applies per GitHub App identity, so adding repositories doesn't raise it. Polling also costs about 180 requests an hour per busy repository, which caps one App installation at about 23 busy repositories; webhook intake (#28) is the parked fix. Treat both as planning estimates. [Polling ceiling](findings.md#summary-what-breaks-first-in-order) [Stack parameter](../../infra/factory-stack.ts#L50) · [Git seed fetch](../../src/adapters/github-app/github-app-adapter.ts#L268) · [Write-budget evidence](findings.md#q2-git-host-when-do-githubs-limits-bind)

The quoted $1.90 per merge covers Bedrock and MicroVM compute in the pre-lane run. The two firewall endpoints alone imply about $577 per 730-hour month for each egress VPC at the ADR's unverified rates, before the $0.065 per GB processing charge. A pilot should include actual networking, storage, logging, orchestration, and reviewer time in its cost per accepted change. [Run cost estimate](findings.md#q8-cost-per-merged-ticket) · [Firewall estimate](../adr/0006-agent-egress-through-network-firewall.md#consequences)

**Since this review (#41):** the bill confirms the firewall estimate: $18.96 a day for the two endpoints. An idle deployment costs about $645 a month, 97% of it networking. With the merge lane, a merged Ticket costs about $0.19 in variable cost (b2, b3), and b1's $1.90 becomes $2.73. Fully loaded, that is about $2.31 per merged Ticket at 10 Tickets a day, $0.66 at 45 and $0.33 at 150, before reviewer time. [Cost per change](cost-per-change.md)

## Pilot decision criteria

Compare comparable backlog items against the team's usual workflow. Track time from ticket to accepted PR, reviewer minutes, acceptance and escalation rates, follow-up defects, and fully loaded cost per accepted change. Require an accountable owner for replaying stalled intake and handling escalations. Expand only if the pilot saves reviewer time or shortens delivery without degrading quality, and the team can recover stalled work.

## Verification scope

Local type checking, the core import check, and CDK synthesis passed. The scoped test run passed 560 tests. The sandbox denied loopback listeners, so the two local runner suites were excluded from that result. The commit mismatch and intake stall were reproduced separately with local fakes. Both reproductions are now tests in the repository (`test/adapters/microvm-runner.test.ts`, `test/core/intake.test.ts`). Live AWS and GitHub results came from the repository's recorded runs.
