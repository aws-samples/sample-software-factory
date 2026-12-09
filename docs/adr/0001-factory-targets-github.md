# The factory operates on GitHub repos

The repos the factory works on (Tickets, branches, PRs, merges) are on GitHub. The design depends on GitHub Apps for short-lived, narrowly scoped tokens minted outside the Runner, and on GitHub's merge queue and webhooks. (Merging no longer uses the merge queue; see ADR-0004.) The factory's own source was first hosted on a git host whose authentication is interactive and per-human, which an unattended Runner can't use.

## Considered Options

- **A git host with interactive, per-human auth as the target:** rejected because an unattended Runner can't authenticate to it. It would also require redoing the rate-limit, merge-queue and token research.
- **Both, behind a git-host interface:** deferred. The Trigger source and push step are kept behind interfaces, so this stays possible.
