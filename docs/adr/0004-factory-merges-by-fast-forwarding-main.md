# The factory merges Autonomous PRs by fast-forwarding `main`, not through GitHub's merge queue

_Amended by ADR-0008: when `main` has moved, a PR waits in a merge lane instead of going back to rework._

GitHub's merge queue needs a paid plan for private repos. The factory instead merges an Autonomous repo's PR itself. Once review and Verify pass, a step outside the Runner fast-forwards `main` to exactly the commit Verify passed. The current tip of `main` must be an ancestor of that commit, so `main` becomes exactly the tree Verify tested. It need not be the commit's direct parent: a PR's branch only moves forward, so it can hold several commits on top of `main`. If `main` moved in the meantime, the fast-forward is rejected and the PR hands off to rework, which merges `main` into the PR's branch (never rewriting it), and Verify runs again. A refusal for any other reason, such as branch protection, is escalated to a human rather than retried. The fast-forward check on the ref (compare-and-swap) is the only thing that orders merges, so no factory-side lock is needed. The factory never force-pushes `main`. This replaces the merge-queue part of ADR-0001. GitHub stays the system of record for PRs and reviews.

## Consequences

- Every merge is tested against the exact `main` it lands on, as with a merge queue of depth one. There's no batching, so each repo merges one PR at a time.
- When many PRs are ready together, all but one lose each race and each spends a rework Run and a Verify Run. That churn showed up in measurements (#19, #21), so ADR-0008 replaced the race with a per-repo merge lane. A PR whose base moved now gets `main` merged in by the factory and one Verify, not rework, Verify and review.
- On plans with branch protection, restrict pushes to `main` to the factory's GitHub App and require the `factory/verify` check. On private repos owned by a free personal account, GitHub can't enforce either rule. There the gate rests on the factory being the only writer to `main`.

## What the factory never merges itself (#18)

Verify reads the Check recipe from the base branch, but the recipe runs what the PR brings: its `package.json` scripts, its test and typecheck config, and its tests. A PR could make Verify pass by changing `"test"` to `exit 0` or by deleting a failing test, without touching `.factory/check.sh`. Since #15 code under test also has Docker, so it could even take over the Verify MicroVM (ADR-0005). So on any repo, Autonomous or not, a PR needs a human merge when its diff against `main`:

- changes a **protected path**: by default `.factory/**`, any `package.json`, `tsconfig*.json`, and Vitest, Vite, Jest, Playwright, Cypress, Mocha and ESLint config;
- deletes a test file, or renames one to where it no longer counts as a test;
- adds a line to a test file that skips tests or narrows a run (`it.skip`, `describe.only`, `test.todo`, `xit`, `pytest.mark.skip`, `t.Skip` and the like), or changes a test file that GitHub gives no patch for;
- is too large for GitHub's compare to list in full (over 300 files).

The core decides this from the diff, outside the Runner, at Verify time (to label the PR `factory:needs-human-merge` early) and again at merge time (the label is only a signal). The PR ends at ready-for-review, with a Ticket comment naming each reason. The protected paths and test-file globs are set per Target repo in `src/config/target-repos.ts`, never in the Target repo. A repo's own lists replace the defaults, but `.factory/**` is always protected.

This narrows the gap but doesn't close it: a PR can still weaken checks in ways a diff rule doesn't see, such as a test helper that always passes. Review judges the diff against the Ticket for that, and a human still decides which repos are Autonomous.

## Considered Options

- **GitHub's merge queue (ADR-0001's original plan):** batches and tests PRs together, but needs a paid plan for private repos, or target repos that are public and owned by an organization.
- **Auto-merge with required, up-to-date checks:** has the same plan limits, and handles many simultaneous PRs worse than either option here.
- **Self-hosted Gitea:** deferred. It gives free branch protection on private repos, but as far as we know it has no merge queue, so this same mechanism would be needed anyway. It would also mean running a network-facing git host and replacing GitHub App tokens with a token-minting scheme of our own. The git host stays behind a port, so a Gitea adapter can be added later.
