# The factory's own Verify Runs are the merge gate, not GitHub Actions

On Autonomous repos, CI is the only thing between an agent and `main`, so its result must be unforgeable and its capacity must be schedulable. Verify Runs execute in a fresh Runner from the per-repo snapshot, with no agent present. They count against factory budgets, and the GitHub App posts their result as the one required check. They read the Check recipe from the base branch, so a PR can't weaken its own checks. A PR that changes the recipe always needs a human merge, and so does one that changes what the recipe runs or deletes or skips tests (ADR-0004, #18).

## Considered Options

- **GitHub Actions on the target repo:** trusted, but each run starts cold, is capped by Actions concurrency, and sits outside the factory's budgets.
- **Full CI inside the agent's Runner:** rejected, because the agent could forge a green result.
- **CodeBuild started by the factory:** trusted and budgetable, but it can't reuse the Runner snapshot.
