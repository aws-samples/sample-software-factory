# An Autonomous merge can require an independent check, from a named App, on the exact commit it merges

Verify's exit status is read from agentd, inside the same MicroVM that runs the PR's code. Code under test has Docker there, so code that takes over the VM could forge a pass (ADR-0005; `06-security.md`, accepted risks). The enterprise CTO review (`docs/research/enterprise-cto-review.md`) asked for evidence the Runner can't influence before the factory moves `main` by itself (#39).

## Decision

**A Target repo's registry entry can name required independent checks.** Each one is a check run name and the slug of the GitHub App that must post it:

```ts
{ repo: "owner/name", autonomous: true, requiredChecks: [{ name: "independent-check", app: "github-actions" }] }
```

The registry rejects `factory/verify` as a required check, and a check run counts only from the named App. GitHub sets a check run's App from the token that posted it. So neither the factory's own App nor anything inside a Runner can satisfy the check. A repo with no `requiredChecks` merges exactly as before, and makes no extra GitHub calls.

**Before any fast-forward of `main`, the commit must have passed every required check.** The gate is in `fastForwardMain`, so it covers both the review's fast path and the merge lane's Verify (ADR-0008). It checks the commit `main` would become: the reviewed head, or the lane's merge commit. A pass on the PR head doesn't cover the merge commit. Each check is one read (`listCheckRuns`, GitHub's check runs for the commit, filtered by name, newest per App). The newest run from the named App must have concluded `success`. GitHub's branch protection also counts `neutral` and `skipped` as passing, but the factory doesn't.

- **Pending** (queued, running, or not reported yet): the PR keeps the lane's turn. The turn stays marked with the Run that found the check pending, and that Run records the outcome `checks-pending` and frees its slot. No Run waits, and none is started. Each sweep (every 5 minutes) looks again. It first checks that the PR is still open, then tries the merge again. It merges once the check passes. If `main` moved meanwhile, the PR stays first in line and the lane merges `main` in and verifies again, as for any PR.
- **Failed**: Escalation, as for a refused fast-forward. The PR is labelled `factory:needs-human-merge` and taken out of draft. The Ticket is labelled `ready-for-human`, with a comment naming each failed check and linking its run. The PR leaves the lane and the next PR moves. The outcome is `checks-failed`.
- **Missing or pending beyond a timeout**: the same Escalation, with a comment saying how long it waited. The timeout is `requiredCheckTimeoutMinutes` per repo, 30 by default. It runs from the moment review and Verify passed, which is when the waiting Run recorded its outcome.

**GitHub enforces it too.** Branch protection on `main` requires the same check from the same App (`app_id` 15368 for GitHub Actions). If the core ever fast-forwarded `main` without it, GitHub would refuse the ref update. The factory already escalates such a refusal (`merge-refused`, ADR-0004).

**The CI workflows are Protected paths on a gated repo.** `.github/workflows/**` and `.github/actions/**` decide what the check runs, so a PR that changes them needs a human merge, whatever the entry's own `protectedPaths` say. The factory's installation tokens never carry GitHub's `workflows` permission, so GitHub refuses a push of theirs that changes a workflow file.

## Why escalate a failure instead of reworking it

The PR passed Verify on the same commit. A failing independent check means the two disagree: Verify was forged, the check's environment differs from the Runner's, or the check is flaky. None of these is the agent's to fix. A rework Run would get a summary that says nothing about its own change, and a forging PR would get another try. A human looks at the disagreement. If it turns out to be noise, they re-run the job and merge the PR.

## Why hold the turn

A pending check holds the lane's turn, as the lane's Verify does. If it gave the turn up, the PRs behind it could merge first, and each merge would make this PR's commit stale. It would then need `main` merged in, another lane Verify and another check. Usually the wait is short. A PR's check starts when its commit is pushed, so on the fast path it has been running since implement or rework pushed. On the lane path it starts when the lane merges `main` in, and it runs alongside the lane's Verify.

## Crash and repeat safety

- **A repeated `runFinished`** (ADR-0014) of a review or lane Verify that found the check pending finds the turn still marked with its Run, and tries the merge again. So it merges, waits, or escalates, as the sweep would. The Run's record keeps `checks-pending`, its first outcome. A repeat that settles the PR (merged or escalated) forgets the Ticket's idle record, which also names `checks-pending`. Otherwise the stranded-Ticket check (ADR-0017) would report a merged Ticket.
- **The sweep** forgets the idle record before it ends the turn. If it crashes between the two, the turn stays held. The next sweep finds the commit already on `main` and calls it merged, or escalates again, which can post a second comment (ADR-0014 accepts that).
- **A Run that fails after recording `checks-pending`** is finished again by `runFailed` or the sweep (ADR-0015), and that tries the merge again.
- `test/core/crash-safety.test.ts` crashes the Ledger at every call of a review and a lane Verify that find the check pending, and of a sweep that merges or escalates a waiting PR. Every Ticket still ends merged or escalated.

## Consequences

- **GitHub cost.** A repo without required checks: none. A check that has already passed when review or the lane's Verify ends: one read per merge. A pending check: two reads per sweep while it waits (the PR, then the check), so at most about 13 over the default 30 minutes. Escalation makes the same four writes as a refused fast-forward. Reads count against the installation's primary rate limit, not the write budget (ADR-0011).
- **Throughput.** A lane merge now takes the longer of Verify and the check, plus up to one sweep interval when the check finishes after Verify. That is up to 5 minutes more per merge, or 20 an hour at most per repo. To recover it, the 1-minute poll could recheck waiting turns too.
- **Outcomes.** `checks-pending` is a Run's last outcome while its PR waits, and it stays that way after the sweep merges the PR. That merge is in the Ticket's comment and on GitHub, but not in the Run's record. `checks-failed` is settled, like `merge-refused`.
- **What it closes, and what it doesn't.** A pass now needs a result from outside the Runner, so a forged exit status in the Verify VM can't merge a PR by itself. The check still runs what the PR brings, so tests a PR weakens pass there too. That risk is still covered by the human-merge rule, review and the choice of Autonomous repos.
- **GitHub can't enforce it everywhere.** Branch protection isn't available on a private repo owned by a free personal account (ADR-0004). There the core's gate still holds, but nothing else backs it.

## Rollout for rddefauw/cohort-005-project (prepared, not applied)

1. Pin the actions in `scripts/independent-check/independent-check.yml` to commit SHAs, confirm `.factory/check.sh` runs on `ubuntu-latest`, and commit the file to the Target repo as `.github/workflows/independent-check.yml`.
2. Open a PR and confirm GitHub reports `independent-check` from `github-actions` on its head.
3. Add `requiredChecks: [{ name: "independent-check", app: "github-actions" }]` to the repo's entry in `src/config/target-repos.ts`, and deploy.
4. Run `scripts/independent-check/protect-main.sh` without `--apply`, read the output, then run it with `--apply`.

PRs already open when the workflow lands have no check on their heads until something pushes to them. They escalate after the timeout. Close them, or push to them, before step 3. Merging `main` into a PR branch after a workflow change on `main` may also need the App's `workflows` permission; check this during rollout.

## Considered Options

- **Rework on a failed check:** keeps the factory unattended, but it gives a forging PR another try, and it spends agent Runs on a disagreement only a human can settle.
- **Give the turn up while waiting:** PRs behind it would go first, but each of their merges would make the waiting PR stale and cost it another lane Verify and check.
- **Wait in a Run, or in the Run workflow:** a Step Functions wait loop could poll the check without the sweep. It would hold a Run, or need new workflow states, for a wait that costs nothing in the Ledger.
- **Trust branch protection alone:** GitHub would refuse the fast-forward, and the factory would escalate every PR whose check was still running. Requiring the check in the core lets it wait instead, and it holds on repos where GitHub can't enforce protection.
- **Read GitHub's combined status or a PR's merge state:** these mix in the factory's own `factory/verify`, and they don't say which App posted a check. Branch protection's `app_id`, and the App slug on each check run, do.
