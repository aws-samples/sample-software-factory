# PRs that passed review wait in a merge lane per repo; the factory merges `main` in itself and doesn't review again

_Amended by ADR-0010: a PR whose merge conflicts or whose lane Verify fails keeps its place in the lane, and the lane's Runs count toward their own cap._

This amends ADR-0004. Under ADR-0004, every PR that passed review raced to fast-forward `main`. When `main` had moved, the PR went back through rework, Verify and review. In a burst of N ready PRs, each merge sent every other PR back once, N(N−1)/2 round trips in total. The model in `docs/research/merge-lane-results.md` (#21) showed that this churn was what limited the factory. A burst of 24 Tickets took 36.5 Runs per merged PR and almost 5 hours. Phase B's load test agreed.

Now a PR that passes review on an Autonomous repo, and needs no human merge, joins its repo's **merge lane**. The lane is a first-in, first-out queue kept in the Ledger. One PR per repo holds the lane's **turn** at a time:

- **Fast path:** if the lane is free and `main` hasn't moved since the PR's commit, the review's merge step fast-forwards `main` at once, as before.
- **Otherwise the PR waits its turn.** When it comes, the factory merges `main` into the PR's branch itself, through GitHub's merge API, with the App's credentials and no Runner. The merge adds a merge commit on top of the branch and never rewrites the branch. The factory then runs one Verify Run on the result. If that Verify passes, the factory fast-forwards `main` to it.
- **No second review.** Review judged the PR's own change against the Ticket. The lane's Verify tests that change on top of today's `main`. Merging `main` in adds only commits that already passed review and Verify on their own.
- **A merge that conflicts** sends the PR to a rework Run, which resolves the conflict. Rework hands off to Verify and review as usual, and the PR then rejoins the back of the lane.
- **A lane Verify that fails** sends the PR to rework too. The PR passed Verify alone but not on today's `main`.
- **When `main` moves during the lane's Verify** (a human merge, say), the fast-forward is rejected. The PR keeps its place, and the lane merges `main` in once more.
- **A PR that was closed, or merged by a human, while it waited** leaves the lane.
- **A branch that gained commits after review** (a human pushed to it) leaves the lane. Its new head goes through an ordinary Verify and review, so the factory never merges commits that review didn't see.

Human-merge PRs and non-Autonomous repos never join the lane. They end at a ready-for-review PR as before.

Every lane Verify Run counts toward the Ticket's Run cap. A PR that keeps failing therefore ends in Escalation, not a loop.

## Consequences

- In the model, a burst of 24 Tickets takes about 4 Runs per merged PR, down from 36.5, and finishes in about an hour instead of almost 5. A 10-Ticket burst through the real core, simulated, matches the model within 10%: 3.9 Runs per merged PR, against 16.5 under the race.
- The lane merges one PR per repo at a time, each waiting for a Verify Run. That caps a repo at about one merge per Verify duration (about 20 an hour with today's Verify times). Batching several PRs into one Verify (the model's "batch" policy) is the next step if a repo needs more.
- The Ledger's turn item, created only if absent, orders merges within a repo. The compare-and-swap on `main` still guards the fast-forward itself, so a human merge in between can't be overwritten.
- The factory now writes merge commits to PR branches. A Run already working on that branch meets a moved branch and becomes a Stale Run, as for any other push.
- If the core crashes while holding a turn, the sweep frees it, keeping the PR first in line. It does so when the turn's Verify Run already has an outcome, or when no Run started within 10 minutes. The sweep also restarts any lane with PRs waiting and no turn held.
- The App's merge needs `contents: write`. The App already holds that permission for the fast-forward.

## Considered Options

- **Keep the race (ADR-0004):** it needs no queue, but its cost grows with the square of the burst size.
- **Batches of k PRs per Verify, bisecting on failure:** cheaper in Verify Runs under heavy load, and only a little faster than one PR at a time at today's loads. It adds bisection logic and makes it harder to tell which PR broke the build. It is deferred until a repo's merge rate needs it.
- **Review again after the lane's merge:** safer against semantic conflicts that tests don't catch, but it costs a review Run per merge and brings back most of the churn. We will add it if lane merges turn out to break `main` in ways Verify misses.
