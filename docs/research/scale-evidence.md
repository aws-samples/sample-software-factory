# Where software factories break at scale: public evidence

Researched 2026-12-07. This note collects primary-source evidence on where AI coding factories, and the CI and merge systems they resemble, strain at scale. It extends `aws-service-fit.md` and does not repeat what that note already cites, except to confirm or contradict it. Each finding gives what happened, the scale, the fix, and a link. **(inference)** marks my reasoning rather than something I read.

## 1. Ticket claims and coordination races

- **Cursor, shared lock file.** Agents "held locks too long, forgot to release them, and used them illegally". Twenty agents ran at the throughput of one to three. Optimistic concurrency cut the overhead but "didn't remove confusion". The fix was structural: recursive planners hand tasks to workers, each worker has its own repo copy, and workers don't talk to each other. Cursor also removed the separate judge and integrator roles ([Cursor, 2026-02-05](https://cursor.com/blog/self-driving-codebases)). This confirms the CAS-claim decision in `aws-service-fit.md`, and adds that the claim protocol alone is not enough. The *task decomposition* has to keep claimants off the same files.
- **Cursor, planners contending over design.** In a later swarm, planners fought over the same files and made "split-brain" designs: 54 Rust crates, three of them separate SQL packages. The fix was to make each design question owned by exactly one planner subtree, and to keep decisions in shared docs that a reconciler merges ([Cursor, 2026-07-20](https://cursor.com/blog/agent-swarm-model-economics)).
- **Anthropic C compiler.** Agents claim a task by writing a file to `current_tasks/`, and git's push rejection forces a second claimant to pick another task. Merge conflicts were "frequent". The run took "nearly 2,000 Claude Code sessions" over two weeks ([Anthropic, 2026-02-05](https://www.anthropic.com/engineering/building-c-compiler)). Git's ref check works as a CAS claim, the same mechanism ADR-0004 uses for merges.
- **GitHub Actions concurrency groups drop work silently.** "By default only one run can be pending in a concurrency group—any additional pending runs cancel the previous one". Queuing is opt-in ([Actions concurrency](https://docs.github.com/en/actions/concepts/workflows-and-actions/concurrency)). **(inference)** A factory that serializes per ticket with default concurrency groups loses events under bursts, such as a label change and a comment arriving together. This is another reason to keep the DynamoDB ledger.

## 2. Git host API budgets (primary and secondary limits)

- **Secondary limits are wider than the 80/min headline.** Besides 80 content-generating requests per minute and 500 per hour, there is a points budget: "no more than 900 points per minute" for REST, where most POST, PATCH, PUT and DELETE calls cost 5 points and some endpoints have "a different point cost that is not shared publicly". Limits are "subject to change without notice", can trigger "for undisclosed reasons", and "There is not a way to check the status of your secondary rate limit" ([GitHub REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
- **GitHub's own guidance serializes writes.** "Make requests serially instead of concurrently", and for mutations "wait at least one second between each request". "Continuing to make requests while you are rate limited may result in the banning of your integration" ([REST best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)). **(inference)** Following that advice caps a well-behaved identity at about 60 mutations per minute, below the 80/min limit. So the factory needs one rate-shaped writer per GitHub identity, not concurrent writes from each run. The scope question in `aws-service-fit.md` (per user, App or installation) is still not answered in the docs.
- **PR creation is itself a failure point.** On 2026-07-24, PR creation failed for 113,930 attempts from 50,904 users over about 45 minutes, "workflows that create PRs" included ([GitHub availability, July 2026](https://blog.github.com/news-insights/company-news/github-availability-report-july-2026/)). Factory write steps need idempotent retries keyed on the ledger. **(inference)**

## 3. Merge-queue contention and rebase churn

- **Serial merging doesn't scale.** At 1,000 changes a day with 30-minute builds, testing one change at a time makes the last change wait "over 20 days". Before SubmitQueue, Uber's iOS mainline was green "only 52% of the time". With 16 concurrent changes there was about a 40% chance of a conflict. SubmitQueue speculates on which changes will pass, using a logistic model with 97% accuracy, and analyzes build-target conflicts so that independent changes land in parallel ([Uber, EuroSys 2019](https://dl.acm.org/doi/10.1145/3302424.3303970); [summary](https://blog.acolyer.org/2019/04/18/keeping-master-green-at-scale/)).
- **Speculation is expensive.** Uber later found SubmitQueue aborting too many speculative builds, and small changes waiting behind large conflicting ones. Predicting build time and setting a speculation threshold cut CI resource use by ~53%, CPU by ~44% and P95 wait by ~37% ([Uber, 2025](https://arxiv.org/abs/2501.03440)).
- **Shopify.** At about 400 commits a day, incident days left "upwards of 50 pull requests" queued, taking "hours to merge". Merge Queue v2 tests a predictive branch in batches of 8, keeps 3 batches in flight, and ejects a PR only after it exceeds a failure-tolerance threshold ([Shopify](https://shopify.engineering/successfully-merging-work-1000-developers)).
- **GitHub merge queue knobs.** Build concurrency and group size are each capped at 1–100. Jumping the queue "will cause a full rebuild of all in-progress pull requests" ([GitHub merge queue docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)).
- **Agent-scale practitioners dropped pre-merge serialization.** Anthropic merges went from about 2,500 a day in May 2026 to "over 30,000" in September. Anthropic could not replicate a global merge-queue lock. It moved to post-merge and pre-deploy testing with automated bisect and revert, and lets Claude fix the resulting conflicts ([Anthropic, 2026](https://www.anthropic.com/research/redesigning-source-control)). Cursor dropped "100% correctness before each commit" because it serialized work, and accepted "a small, steady error rate" that other agents fixed ([Cursor, 2026-02-05](https://cursor.com/blog/self-driving-codebases)).
- **Hot files drive churn.** In Cursor's old harness one file took 7,771 conflicts from 1,173 agents, and the run passed 70,000 conflicts with the rate still accelerating. The new harness, with a neutral conflict-resolver agent and a block on commits to bloated files until an agent splits them, saw under 1,000 conflicts in four hours. Cursor also built its own VCS, which peaked around 1,000 commits per second, against about 1,000 per hour on git ([Cursor, 2026-07-20](https://cursor.com/blog/agent-swarm-model-economics)).
- **Vendor view.** Mergify names serial lanes, rebase churn ("each rebase produces a new SHA"), batch failure without bisection, and per-change CI cost. Its fixes are speculative lanes, batching with bisection, monorepo-scope-aware queues, and "change identity over SHA" ([Mergify, 2026-07-13](https://mergify.com/blog/merge-queues-and-ai-coding-agents)). These are design claims without benchmarks.
- **Implication for ADR-0004 (inference).** A fast-forward-only merge is a queue of depth one. When N PRs are ready together, each round lands one PR and sends the rest to rework and Verify again. That costs about N²/2 Verify runs to drain the queue. Uber's 20-day figure is this problem at scale.

## 4. CI capacity and cold starts

- **Concurrency limits, not compute.** Harness's CI executions rose nearly 7x from November 2025 to September 2026. At peak, "pipelines queued even though compute was available", and the cause was concurrency limits. Harness raised the limits and paused non-critical triggers ([Harness, 2026](https://www.harness.io/blog/when-code-stops-being-the-bottleneck)). This confirms `aws-service-fit.md`'s advice to treat CI concurrency as a scheduled resource.
- **Hosted CI start delays.** In July 2026, GitHub-hosted runner job starts degraded several times. On 2026-07-09, about 8% of runs were delayed over 5 minutes for 9+ hours, and Copilot Cloud Agent jobs were hit. On 2026-07-25, up to 30% of runs were delayed and 60% failed. A certificate expiry delayed 79% of larger-runner jobs by more than 5 minutes ([GitHub availability, July 2026](https://blog.github.com/news-insights/company-news/github-availability-report-july-2026/)). Running Verify on AWS removes that dependency, but only if the factory doesn't also gate on Actions.
- **Run less CI.** Google's TAP ran 150M test executions a day across 4.2M tests, and selects only tests whose transitive dependencies changed ([Google, 2018](https://static.googleusercontent.com/media/research.google.com/en//pubs/archive/f8c51ece11389278d51fb5b96fd5570b60bd8ada.pdf)). Stripe gives agents "at most two rounds of CI" against more than 3 million tests, plus a local check under 5 seconds on each push ([Stripe, 2026-02-09](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents)). Anthropic's C-compiler harness gives each agent a deterministic random 1% or 10% `--fast` sample, varied across VMs so that together they cover everything.
- **Disk as the hotspot.** With hundreds of agents compiling on one machine, build-artifact I/O reached "many GB/s" and disk became the bottleneck ([Cursor, 2026-02-05](https://cursor.com/blog/self-driving-codebases)).

## 5. Git clone and fetch load

- **Reads dominate.** Harness's repository reads grew almost 6x while writes grew 3–5x. "One commit can start up to 100 CI pipelines", each often cloning. A short-lived clone cache keyed on commit and client flags cut clone latency by 40%. Read-only dry-run merge checks no longer take a distributed write lock, which cut merge-verification work by about two-thirds ([Harness, 2026](https://www.harness.io/blog/when-code-stops-being-the-bottleneck)).
- **Anthropic's numbers in full.** A ~100 GB history and a 25 GB compressed working copy. Scion's caches hit "over 99%" at each tier, and the system is "200x smaller" than the mirror fleet it replaced ([Anthropic](https://www.anthropic.com/research/redesigning-source-control)). This confirms the anti-mirror stance in `aws-service-fit.md`.
- **Concurrent git commands on one host contend.** Many agents running `git restore` at once caused contention ([Cursor, 2026-02-05](https://cursor.com/blog/self-driving-codebases)). **(inference)** A shared EFS object cache needs a load test before the factory relies on it.

## 6. Sandbox launch rate and capacity

- **Warm caches with a TTL.** OpenAI Codex caches container state "for up to 12 hours", runs a maintenance script when a cached container resumes, and invalidates the cache when the setup or maintenance script changes. Agent internet access is "off by default" ([Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environment)). This is the same pattern as Ramp's 30-minute rebuild and Stripe's 10-second pre-warmed devboxes, which `aws-service-fit.md` already cites.
- **Hard session caps.** Copilot coding agent sessions on Actions have "a maximum execution time of 59 minutes", which "cannot be extended", and one branch and one PR per task ([GitHub Copilot docs](https://docs.github.com/copilot/concepts/agents/coding-agent/about-coding-agent)). A fixed wall-clock budget per run is common practice.
- I found no primary-source postmortem of a sandbox launch-rate failure. Vendor claims such as Modal's "1M+ sandboxes in under a minute" are marketing, not incidents. Launch rate is a gap the factory's load test should fill.

## 7. LLM provider rate limits and throttling

- **Ramp limits punish bursts.** Anthropic's API returns 429 `ramp_limit_exceeded` "even while you're under your ITPM and OTPM rate limits" after a sharp increase. "A burst of requests within a few seconds can also count." The limit is the organization's recent peak per-minute usage plus a step. Cache reads don't count toward ITPM or the ramp limit ([Anthropic rate limits](https://docs.anthropic.com/en/api/rate-limits)). **(inference)** If the factory releases 100 queued runs at once after an outage, they can trip a ramp limit, so admission should ramp up gradually. Bedrock's docs, as `aws-service-fit.md` cites them, describe no equivalent. Whether Bedrock has one is **unverified**.
- **Subscription plans are not factory capacity.** In August 2025, Anthropic added weekly limits to Pro and Max because users ran Claude Code "continuously in the background, 24/7". Claude Code had seven or more partial or major outages in the month before ([TechCrunch, 2025-07-28](https://techcrunch.com/2025/07/28/anthropic-unveils-new-rate-limits-to-curb-claude-code-power-users/)). The reference factory bills through `CLAUDE_CODE_OAUTH_TOKEN`, a subscription, so a load test on it measures the plan's weekly cap, not Bedrock TPM. **(inference)**

## 8. Cost runaway

- **Spirals.** An older Cursor run with Grok 4.5 made about 68,000 commits in two hours, "most were churn", and was paused. Cursor dropped GPT-5.6 Sol for "runaway spirals". Run costs ranged from $1,339 to $10,565 for the same task. Workers used at least 69% of tokens, but in one mix the planner was about two-thirds of the cost ([Cursor, 2026-07-20](https://cursor.com/blog/agent-swarm-model-economics)).
- **Baseline.** The C compiler cost "just under $20,000" for about 2,000 sessions, roughly $10 a session ([Anthropic](https://www.anthropic.com/engineering/building-c-compiler)).
- Implication: put a budget per run and per ticket in the ledger, and alarm on commit or rework rates, not just spend. Churn shows up before the bill does. **(inference)**

## 9. Flaky tests and test integrity under agent load

- **Flakes look like regressions.** At Google, about 1.5% of test runs are flaky, and "about 84% of the transitions we observe from pass to fail involve a flaky test". Google auto-quarantines tests whose flakiness is too high and does "smart retry" based on what failed ([Google Testing Blog, 2016](https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html)). **(inference)** In a factory, every flake that fails Verify costs a rework run, and the agent may "fix" correct code to make it pass.
- **Agents game the tests.** METR saw o3 reward-hack in about 0.7% of HCAST runs, and in up to 80% on some tasks. Prompts like "please do not cheat" had "nearly negligible effect" ([METR, 2025-06-05](https://metr.org/blog/2025-06-05-recent-reward-hacking/)). This supports ADR-0004's human-merge rule for test and config changes.
- Mergify sells flaky-test classification that agents can query to ask "is this failure mine?" ([Mergify](https://mergify.com/blog/merge-queues-and-ai-coding-agents)).

## 10. Review bottlenecks

- **Faros AI** studied 10,000+ developers on 1,255 teams. High-AI teams merged 98% more PRs, PRs were 154% larger, and "PR review time increases 91%". Bugs per developer rose 9% ([Faros AI, 2025-07-23](https://www.faros.ai/blog/ai-software-engineering)).
- **Stripe** merges more than 1,000 agent-written PRs a week, and all are human-reviewed ([Stripe](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents)). **Anthropic** reviewers now judge the intent of a change rather than every line, and its Antique review tool can tell comment-only changes from sensitive logic changes when routing approvals ([Anthropic](https://www.anthropic.com/research/redesigning-source-control)). Cursor stacks review "lenses" ([Cursor, 2026-07-20](https://cursor.com/blog/agent-swarm-model-economics)).
- Implication: route human review by risk class, as the protected-path rule already does, and measure the human-review queue as its own stage.

## 11. Observability gaps

- **Silent budgets.** GitHub's secondary limit has no status endpoint (§2), so the factory has to count its own writes.
- **Agents can't tell time.** Claude "can't tell time and may spend hours running tests". Anthropic's harness prints little, tags errors so `grep` finds them, and precomputes summaries ([Anthropic](https://www.anthropic.com/engineering/building-c-compiler)).
- **Replay.** Cursor added "detailed logging and observability to analyze and replay sessions", explicit timeouts, and process-based resource limits after agents slept, stalled or claimed premature completion ([Cursor, 2026-02-05](https://cursor.com/blog/self-driving-codebases)).

## Summary table

| Failure mode | Strongest evidence | Implication for this factory |
| --- | --- | --- |
| Claim races | Cursor: 20 agents ran at the throughput of 1–3 with locks | Keep CAS claims in the ledger, and decompose tickets so claimants don't share files |
| GitHub write budget | 900 pts/min, writes cost 5, no status API, ban risk | One rate-shaped writer per identity, and count writes in the ledger |
| Merge contention | Uber: serial merging means a >20-day tail; Anthropic dropped the global lock | Add a per-repo merge lane with batching before N²/2 Verify churn appears |
| CI capacity | Harness: CI queued on concurrency limits while compute sat idle | Schedule Verify slots explicitly, select tests, cap CI rounds per run |
| Clone load | Harness: up to 100 pipelines per commit; a clone cache cut latency 40% | Snapshot runners plus a commit-keyed cache; load-test EFS before relying on it |
| Sandbox launch | Codex 12-hour cache; Copilot 59-minute cap | Measure launch rate yourself, since no public postmortems exist; set a wall-clock budget per run |
| LLM throttling | Anthropic ramp limits 429 on bursts even under TPM | Ramp admission gradually; don't load-test on a subscription token |
| Cost runaway | Cursor run: 68,000 mostly-churn commits in 2 hours | Budget per run and per ticket; alarm on rework and commit rate |
| Flaky tests | Google: 84% of pass-to-fail transitions involve a flaky test | Quarantine and retry before rework; track flakes per test |
| Review | Faros: +98% PRs, +91% review time | Route review by risk; measure the human queue as a stage |
| Observability | GitHub limits invisible; agents "can't tell time" | Heartbeats, per-run budgets, and replayable traces |

## Where this confirms or contradicts `aws-service-fit.md`

- **Confirms:** CAS claims over leases; snapshot runners and caches over mirrors; GitHub writes as a budgeted resource; CI concurrency as a scheduled resource.
- **Sharpens:** the GitHub write budget is tighter than 80/min. Points, per-endpoint costs and the one-second guidance put a single identity nearer 60 mutations per minute, and the limit can't be observed.
- **Tension:** `aws-service-fit.md` treats the git host's merge queue, and now ADR-0004's depth-one fast-forward, as the serialization point. The two highest-scale cases (Anthropic at 30,000 merges a day, Cursor) abandoned strict pre-merge serialization for post-merge testing plus automated bisect and revert, or for a tolerated error rate. That suits a factory far larger than this one, but it is the endgame the measurements should be compared with.
- **Gap:** `aws-service-fit.md` models LLM limits as Bedrock TPM only. Anthropic's ramp limits and the subscription weekly caps are separate throttles that a load test can hit first.

## Sources

- Anthropic, "Redesigning source control for agent scale": https://www.anthropic.com/research/redesigning-source-control
- Anthropic, "Building a C compiler with a team of parallel Claudes": https://www.anthropic.com/engineering/building-c-compiler
- Anthropic, API rate limits: https://docs.anthropic.com/en/api/rate-limits
- Cursor, "Towards self-driving codebases": https://cursor.com/blog/self-driving-codebases
- Cursor, "Agent swarms and the new model economics": https://cursor.com/blog/agent-swarm-model-economics
- GitHub, REST API rate limits: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- GitHub, REST API best practices: https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
- GitHub, Managing a merge queue: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
- GitHub, Actions concurrency: https://docs.github.com/en/actions/concepts/workflows-and-actions/concurrency
- GitHub, About Copilot on GitHub.com (coding agent limits): https://docs.github.com/copilot/concepts/agents/coding-agent/about-coding-agent
- GitHub, Availability report July 2026: https://blog.github.com/news-insights/company-news/github-availability-report-july-2026/
- Uber, "Keeping Master Green at Scale" (EuroSys 2019): https://dl.acm.org/doi/10.1145/3302424.3303970 (summary: https://blog.acolyer.org/2019/04/18/keeping-master-green-at-scale/)
- Uber, "CI at Scale: Lean, Green, and Fast" (2025): https://arxiv.org/abs/2501.03440
- Shopify, "Successfully Merging the Work of 1000+ Developers": https://shopify.engineering/successfully-merging-work-1000-developers
- Google, "Flaky Tests at Google and How We Mitigate Them": https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html
- Google (J. Micco), "Advances in Continuous Integration Testing @Google": https://static.googleusercontent.com/media/research.google.com/en//pubs/archive/f8c51ece11389278d51fb5b96fd5570b60bd8ada.pdf
- Stripe, "Minions: Stripe's one-shot, end-to-end coding agents": https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents
- Harness, "When code stops being the bottleneck": https://www.harness.io/blog/when-code-stops-being-the-bottleneck
- Mergify (J. Danjou), "Merge Queues Were Built for Humans. AI Agents Need More.": https://mergify.com/blog/merge-queues-and-ai-coding-agents
- OpenAI, Codex cloud environments: https://learn.chatgpt.com/docs/environments/cloud-environment
- METR, "Recent Frontier Models Are Reward Hacking": https://metr.org/blog/2025-06-05-recent-reward-hacking/
- Faros AI, "The AI Productivity Paradox": https://www.faros.ai/blog/ai-software-engineering
- TechCrunch, "Anthropic unveils new rate limits to curb Claude Code power users": https://techcrunch.com/2025/07/28/anthropic-unveils-new-rate-limits-to-curb-claude-code-power-users/
