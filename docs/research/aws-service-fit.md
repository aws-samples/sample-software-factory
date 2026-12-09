# AWS service fit for an AI coding software factory

Researched 2026-11-30. AWS quotas, prices, preview flags and roadmaps change often. Every number below carries its source and was read on that date. Re-check before you design against a number. Claims marked **unverified** could not be confirmed from a primary source. Claims marked **(inference)** are my reasoning, not a documented fact.

Updated 2026-12-01 with findings from *SA Guide – Agent Sandboxing on AWS, Q4 2026*, an Amazon-internal guide by the Startup Solutions Architecture EMEA Agentic CoP. It is cited below as **[SA sandbox guide]**. It is an expert, trusted source, but it does not cite its own sources. Where it conflicted with AWS docs, I re-checked the docs on 2026-12-01.

## Decisions (2026-12-01)

These decisions came out of reviewing the research below. The sections that follow keep the evidence, and their recommendations have been updated to match.

| Component | Decision | Why |
| --- | --- | --- |
| Ticket tracker | **Use an off-the-shelf tracker** (GitHub Issues to start) as the human interface for intent: humans file, comment and label there. **Keep execution state in a DynamoDB run ledger**, with claims as conditional writes on `(ticket, task, generation)`. Batch status write-backs to the tracker. No queue replaces the tracker. | Ticket volume is not the scaling problem. Using the tracker as the coordination layer is: GitHub's write budget (80/min, 500/h secondary limits) and labels that can't be claimed atomically. The ledger is required once runs leave GitHub Actions' concurrency groups. |
| Git host | **GitHub stays the system of record** (PRs, reviews, merge queue). For reads, add these in order and only as measurement demands: (1) **per-repo runner snapshots with the checkout baked in**, rebuilt on a clock, then a delta `git fetch` per run; (2) a **shared git object cache on EFS**; (3) only if delta fetches still hit GitHub limits, an **in-VPC read mirror**, preferring a plain bare repo or git server over CodeCommit. S3 bundles are used as snapshot-build input and for moving a run's commits out of the sandbox, not as a primary read path. For writes: push from a step outside the sandbox, use the merge queue, and reap run branches. | Snapshots remove most clone load cheaply. Mirrors add sync and drift problems (Anthropic) and don't help writes, which are the real wall at high merge rates. CodeCommit has no published throughput quota and caps open PRs at 1,000. |
| Orchestrator | **A small custom resource manager plus Step Functions Standard per run.** SQS fair queues, one per priority class (human-waiting, normal, background), grouped by team or repo. An admission-controller Lambda reserves every budget a run needs with DynamoDB conditional updates: Bedrock TPM per model and Region (adaptive, backing off on throttles), sandbox launch rate and memory quota, GitHub writes, CI slots, and dollars per team. Step Functions releases budgets on every exit path, and a sweeper reclaims leaks. The Bedrock service tier per task stands in for preemption. **Later option:** AWS Batch fair share with tiny Fargate "launcher" jobs, once several teams need weighted shares. | Managed sandboxes do placement, so YARN or Ray placement isn't needed. What's scarce is budgets, which no AWS scheduler models as rates. Batch's fair share with decay is the hard part to hand-write, so keep the budget model behind an interface Batch could take over. |
| Runner | **Lambda MicroVMs, as the single sandbox implementation**, behind a thin runner interface. Per-repo snapshot from a `Dockerfile` (checkout, dependencies, browser, Postgres). Every run stays under 8 hours, including suspended time, and long tasks checkpoint by pushing to a branch. All egress goes through a Network Connector into an egress VPC. No GitHub credentials in the sandbox. **Gate:** a one-day spike on the reference repo before committing (§6). | It is the only fully managed option that runs Docker, which any repo with Testcontainers, docker compose or a per-run database needs. It bursts to 16 vCPU / 32 GB and can suspend and resume. AgentCore microVMs can't run Docker. Nitro Sandboxes on EKS have the best egress control but you operate the cluster. |
| Observability | **CloudWatch as the backend, fed by a central OTel collector in the egress VPC.** Sandboxes export Claude Code OTLP (metrics, events, beta traces) over the Network Connector to an ADOT Collector service on Fargate, which writes to CloudWatch with its own role. The sandbox holds no telemetry credentials. A **run-level view** is built from out-of-sandbox sources: the run ledger, Step Functions history, resource-manager metrics, and Bedrock and runner throttles. Alarms file tickets. The AgentCore Observability GenAI dashboard is an optional extra to test, not a dependency. | We're not on AgentCore Runtime. Claude Code emits token and cost as real metrics but only partly follows GenAI semantic conventions, and it can't SigV4-sign. In-sandbox telemetry is forgeable by a prompt-injected agent, so budgets, billing and audit use sources outside the sandbox. |
| Cross-cutting | *Not yet discussed.* Recommended: treat Bedrock TPM as the scarcest resource (it is the resource manager's main budget). Apply the sandbox threat model in §8.1: egress allow-list in the VPC, a minimal execution role (Bedrock invoke plus cache read), GitHub App tokens minted outside the sandbox. | AGENTS.md mentions neither the quota nor the sandbox threat model. |

## 1. Baseline: the AI Hero reference factory

Sources: the `software-factory` skill and the factory workflows on the `origin/live-run-through` branch of `../cohort-005-project`. The `main` branch has only an early `.sandcastle/main.ts` loop. The files are `.agents/skills/software-factory/{SKILL,RUNNERS,TICKET-TRACKERS,GIT-HOSTS,OBSERVABILITY-PLATFORMS,EXAMPLE-TASKS}.md`, `.github/workflows/agent-{implement,review,explore,implement-spec}.yml` and `.sandcastle/agent-workflows/**`.

**Vocabulary (SKILL.md):** a **task** is a kind of work: explore, implement, review, rework, decompose, ratchet or retro. A **trigger** starts a **run**. A run executes on a disposable **runner** and never waits for a human. It ends, and a later human change to the tracker or git host triggers a new run. The **orchestrator** "receives triggers, starts runs on runners, and records which runs are queued, in flight or finished". A run's only memory is the tracker, the git host and the orchestrator.

**The "All on GitHub" design as built:**

1. **Trigger and claim.** A human adds the `agent:implement` label to an issue, and `issues: labeled` starts a workflow. Claiming is the Actions `concurrency` group `agent-implement-<issue#>` with `cancel-in-progress: false`, so a second label event waits instead of building twice. The first step swaps `agent:implement` for `agent:in-progress`. A failed run adds `agent:blocked`.
2. **Runner.** A GitHub-hosted `ubuntu-latest` job with `timeout-minutes: 45`. Each run checks out with `fetch-depth: 0`, runs `npm ci`, installs Claude Code and a browser, and migrates and seeds a fresh database. The agent is `sandcastle.run({ agent: claudeCode("claude-opus-5-5"), sandbox: noSandbox() })`, authenticated with a Claude subscription OAuth token.
3. **Isolation of credentials.** The agent's step holds no GitHub token. A separate step pushes using a fine-grained PAT, with git hooks disabled (`core.hooksPath=/dev/null`). The workflow comments say this is "tidiness, not a wall", because the agent shares the machine.
4. **Work comes back.** Each run pushes a fresh branch `agent/issue-<n>-<run_id>` and opens a **draft** PR. It then adds `agent:review`, which starts the memory-less review workflow: diff, `CODING_STANDARDS.md` and the originating issue. The review commits fixes and never force-pushes. If the branch moved during the run, it pushes to a fallback branch and labels the PR blocked. It then marks the PR ready, and a human merges.
5. **Chaining.** Every hop is a label applied with the PAT, because events caused by `GITHUB_TOKEN` start no workflows.
6. **Observability.** The Actions run page is the observability platform: a deliberate "none".

What the AWS mapping has to reproduce: event-to-run dispatch, one claim per (ticket, task), disposable runners with a full dev environment (including a database), credentials kept out of the agent, branch-per-run push semantics, label- or event-based chaining, and a per-run record.

## 2. Where factories break at scale (evidence)

| Failure mode | Evidence (first-party unless marked) | Implication for the AWS design |
| --- | --- | --- |
| **Git host read fan-out (clones and fetches)** | Anthropic: "on the order of 25 million code checkouts per day for CI". Fetched naively, that would be "over 600 PB of git traffic per day". At peak they ran "several hundred internal git mirrors", and the mirrors "became harder to operate as merge rates grew"; seeds drifted from main ([Anthropic, 2026-10-13](https://www.anthropic.com/research/redesigning-source-control)). GitHub: CI clones or fetches the same branch tip "thousands of times per minute". One repo went from 44M to 181M daily requests between March and May ([GitHub, 2026-10-06](https://github.blog/engineering/architecture-optimization/building-git-infrastructure-for-agent-scale-development/); [GitHub, 2026-11-05](https://github.blog/engineering/architecture-optimization/inside-githubs-new-git-storage-architecture/)). | Do not clone per run. Start runners from a snapshot that already holds the repo and its dependencies, then fetch only the delta. |
| **Git host write contention** | GitHub: pushes grew 4.9x year over year, to 3.35B per month. Merge queues and trunk-based development "funnel merges onto a single ref". A push is "only as fast as the slowest replica". GitHub moved to per-reference quorum for "3–4x higher throughput" on writes to different refs ([GitHub, 2026-10-21](https://github.blog/engineering/architecture-optimization/the-bridge-to-agent-scale-git-infrastructure/)). Its new architecture (limited private preview) handled "5,000 concurrent agents … 7,200 pushes per second to a repo". | Branch-per-run, as the reference already does, is the agent-friendly pattern. The main-branch ref and the merge queue are the serialization point. |
| **Merge conflicts and merge-queue throughput** | Anthropic: a global merge-queue lock "couldn't be replicated at agent scale", because "hundreds or thousands of changes can merge during a test run". They let Claude fix the conflicts instead (same post). GitHub's merge queue was built because trains of up to 15 PRs "derailed" and developers waited 8+ hours; it now ships "30 or more changes at once" ([GitHub, 2024-03-06](https://github.blog/engineering/engineering-principles/how-github-uses-merge-queue-to-ship-hundreds-of-changes-every-day/)). | Keep merges on the git host's merge queue. Add a **rework** task triggered by "merge conflict" or "queue ejected" events. |
| **Ticket-claim races and duplicate work** | Cursor: with shared-file locks, "Agents would hold locks for too long, or forget to release them entirely", and "Twenty agents would slow down to the effective throughput of two or three". Optimistic concurrency was "simpler and more robust" ([Cursor, 2026-01-14](https://cursor.com/blog/scaling-agents)). Anthropic's C compiler: 16 agents claimed tasks with lock files in git. On the single big Linux-kernel task, all agents "hit the same bug and overwrote each other's fixes" ([Anthropic, 2026-02-05](https://www.anthropic.com/engineering/building-c-compiler)). | Claim with a compare-and-swap, never a lease you must remember to release. Size tasks so that agents can actually split the work between them. |
| **Sandbox cold start and cost** | Stripe: devboxes are pre-warmed and "can be spun up in 10 seconds" ([Stripe, 2026-02-09](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents)). Ramp keeps an image per repo, rebuilt every 30 minutes, so "at most, the repository is 30 minutes out of date". Sandboxes warm when the user starts typing ([Ramp, undated](https://builders.ramp.com/post/why-we-built-our-background-agent)). The reference factory spends each run on checkout, `npm ci`, a browser install and a DB seed. | Snapshot-restore runners (AgentCore V2, Lambda MicroVMs) and a scheduled snapshot-rebuild task. |
| **CI capacity** | Stripe caps agents at "often one, at most two, CI runs", because each round costs tokens, compute and time. Anthropic: Scion cut CI checkout CPU, a "25% CPU capacity win". GitHub Actions ran 3.26B times in September 2026, 4x a year earlier. Actions caps concurrent jobs at Free 20, Pro 40, Team 60 and Enterprise 500, and queues at most 500 workflow runs per 10 seconds ([GitHub Actions limits](https://docs.github.com/en/actions/reference/limits)). | Run fast local checks inside the runner, cap full-CI rounds per run, and treat CI concurrency as a scheduled resource. |
| **Git host API budget** | GitHub App installation: 5,000 requests per hour, up to 12,500 with scaling, or 15,000 on Enterprise Cloud. Secondary limits: "no more than 80 content-generating requests per minute" and 500 per hour, plus 100 concurrent requests ([GitHub REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). | **(inference)** The reference implement run makes about 10 content-creating calls (label edits, comment, PR create, label hand-off). That caps one identity at roughly 50 implement runs per hour before the 500/hour secondary limit. Treat GitHub writes as a budgeted resource. The docs do not say what scope the content-creation limit applies to (per user, per app, or per installation): **unverified**. |
| **LLM rate limits as a shared resource** | Bedrock deducts `input + max_tokens` from TPM at request start. Output burns down at 10x for Claude Opus 5.5 ([Bedrock token burndown](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html)). Quota increases "aren't granted automatically", and priority goes to customers already consuming their quota ([Bedrock runtime quotas](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-runtime.html)). The C compiler run used about 2B input and 140M output tokens over two weeks with 16 agents. Cursor reports "trillions of tokens". | Model TPM as a scheduled resource per model and Region. Set `max_tokens` close to real output size, use prompt caching (cache reads do not count against quota), and choose a service tier per task. |
| **Observability of long-running agents** | Anthropic runs "superfan" agents that watch component telemetry. Cursor: "some agents run far too long", and periodic fresh starts are needed against drift. The reference factory relies on the Actions run page. | You need per-run traces, stuck-run alarms (heartbeats), and a cost rollup per run. |

## 3. Ticket tracker

**Candidates**

- **SQS standard queue.** Visibility timeout defaults to 30 seconds. It can be extended with `ChangeMessageVisibility`, up to "a maximum limit of 12 hours from when the message is first received", and extending it "doesn't reset this 12-hour limit". Delivery is at-least-once, so SQS "doesn't guarantee that a message won't be delivered more than once within the visibility timeout period". The in-flight limit is about 120,000 ([SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)). Retention is 4 days by default, 14 days maximum, and messages are at most 1 MiB ([SQS message quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html)). **Fair queues:** set a `MessageGroupId` on a standard queue and SQS keeps a noisy tenant from inflating other tenants' dwell time. There is no throughput penalty, and SQS "does not limit the consumption rate per tenant" ([SQS fair queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-fair-queues.html)).
- **SQS FIFO queue.** Messages in one message group are delivered strictly in sequence: the next is held until the in-flight one is deleted or its timeout expires ([SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)). That is a per-ticket mutex, equivalent to the reference's `concurrency` group, if `MessageGroupId = ticket`. Throughput is 300 TPS per partition, or up to 70,000 TPS in high-throughput mode in the large Regions, with no quota on the number of groups ([SQS message quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html); [FIFO quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-fifo.html)).
- **DynamoDB.** Condition expressions make a write proceed only if a condition holds. For example, `attribute_not_exists(Id)` rejects the write when the item already exists ([DynamoDB condition expressions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html)). That is the optimistic-concurrency claim Cursor found robust. Streams keep each change "exactly once", ordered per item, for 24 hours, and can trigger Lambda ([DynamoDB Streams](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Streams.html)).
- **Kinesis.** A partitioned, ordered log. **(inference)** It has no per-record ack or lease, so claiming individual tickets needs another store anyway. It suits an audit or event firehose (every factory event, replayable), not work claiming. Kinesis quotas were not checked for this doc.
- **EventBridge.** The natural ingress bus for webhooks (GitHub or Linear, through a signature-verifying Lambda or API destination) and the router to SQS or Step Functions. EventBridge Scheduler supplies the clock triggers, such as a daily ratchet run. Not quota-checked here.

**Is a queue a replacement for a tracker?** No. In the reference design, the tracker is "the factory's human interface: humans schedule work by filing tickets, talk to agents in their comments" (SKILL.md). The skill says to "favour an off-the-shelf ticket tracker". SQS has no comments, search, permissions UI or history beyond 14 days. A queue is the right **dispatch layer in front of** the tracker:

- **Lease.** The visibility timeout is a lease the runner heartbeats. Its 12-hour ceiling exceeds the runner's 8-hour cap (Lambda MicroVMs, §6), so it fits. In this design the in-flight run is tracked by a Step Functions task token anyway.
- **Fairness.** `MessageGroupId = team or repo` on a fair queue.
- **Durability of a burst.** The backlog is unlimited.
- **Duplicate suppression.** SQS alone does not give it, because delivery is at-least-once. The claim must be a DynamoDB conditional put on `(ticket_id, task, generation)`.

**Decision.** Keep GitHub Issues (or Linear) as the tracker, as the reference does. It holds intent. Execution state lives in a **DynamoDB run ledger** with conditional-write claims, which also fills the orchestrator's "queued, in flight, finished" record. That ledger is the one required addition. Write status back to the tracker in batches, which spends less of the GitHub write budget.

How much dispatch machinery to add depends on scale:

- **Small:** tracker webhooks straight to the orchestrator.
- **Medium:** add the run ledger.
- **Large or multi-team:** the SQS fair queues that the orchestrator's admission controller reads (§5), for burst absorption and fairness.

**Trade-off:** you now keep two sources of truth (tracker labels and the ledger). Reconcile them by treating the tracker as intent ("please implement") and the ledger as execution state.

**Hypothesis check.** "Will a traditional ticket tracker run into scale or concurrency problems?" The evidence points at **API write budgets** (GitHub's 80-per-minute and 500-per-hour content-creation limits) and **non-atomic claims** (labels are not compare-and-swap). Ticket volume is not the problem. A distributed queue helps with the second issue only when paired with a conditional-write ledger. It helps with the first only if you deliberately batch tracker writes.

## 4. Git host

**Status checks**

- **CodeCommit is GA and open to new customers again.** On 2025-11-24 AWS wrote: "CodeCommit is returning to full General Availability, effective immediately … New customer sign-ups are open as of today". The same post promised "Git LFS Support (Q1 2026)" and new Regions eu-south-2 and ca-west-1 "Starting Q3 2026" ([AWS DevOps Blog](https://aws.amazon.com/blogs/devops/aws-codecommit-returns-to-general-availability/)). Whether LFS actually shipped is **unverified**: the doc-history page did not render for me. The current user guide carries no deprecation notice ([CodeCommit user guide](https://docs.aws.amazon.com/codecommit/latest/userguide/welcome.html)). The reference repo's GIT-HOSTS.md (surveyed 2026-10) agrees that CodeCommit reopened.
- **CodeCatalyst is closed to new customers.** "We have made the decision to close new customer access to Amazon CodeCatalyst, effective November 7, 2025 … we do not plan to introduce new features" ([CodeCatalyst migration](https://docs.aws.amazon.com/codecatalyst/latest/userguide/migration.html)). It is not an option.

**CodeCommit limits that matter to a factory** ([CodeCommit quotas](https://docs.aws.amazon.com/codecommit/latest/userguide/limits.html); [endpoints and quotas](https://docs.aws.amazon.com/general/latest/gr/codecommit.html)):

- At most 1,000 open pull requests per repository. A busy factory with draft PRs per run will hit that.
- At most 100 files per commit and 6 MB per file through the API or console. Git itself allows 2 GB blobs.
- At most 20,000 `want` lines per fetch (raisable per repo). At most 4,000 refs per push. At most 10 triggers per repo.
- **No published git request-rate or throughput quota.** The only adjustable quota listed is 5,000 repositories per Region. Its behavior under thousands of concurrent fetches is therefore **unverified**. Benchmark it before relying on it.
- The guide warns that large numbers of branches slow pack negotiation, and recommends deleting refs that are no longer needed. Branch-per-run factories need a branch-reaper task.

**Alternatives for clone load (AWS-side)**

- **Snapshot the repo into the runner image.** AgentCore Runtime V2 restores each session from a snapshot taken after a build-time warmup hook. Images can be up to 10 GB, and V2 promises cold starts that stay consistent "regardless of concurrency or image size" ([AgentCore Runtime how it works](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-how-it-works.html)). Lambda MicroVM images are likewise snapshots of a fully initialized `Dockerfile` environment ([Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html)). This is Ramp's pattern: rebuild every N minutes, then `git fetch` only the delta at start.
- **Shared caches on EFS or S3 Files.** AgentCore microVM runtimes can mount EFS or S3 Files access points shared across sessions (VPC mode, or PUBLIC mode in preview on V2), or an S3 bucket prefix per session ([AgentCore file systems](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-persistent-filesystems.html)). Use them for the npm or pip cache and a git object cache (`git clone --reference` or alternates). **(inference)** Whether a shared, read-mostly git object store on EFS performs well under hundreds of concurrent readers is unverified.
- **S3-stored seed bundles.** A scheduled task writes a `git bundle` to S3, and runners fetch the delta on top of it. **(inference)** Anthropic's caution applies: "seeds drifted from the tip of main".

**GitHub's own direction.** GitHub is moving storage to Azure Blob, with per-ref quorum, virtual read replicas, and planned "clone-free reads, an atomic multi-file commit API, event streams". The new storage architecture is in "limited private preview" with a "broader rollout planned for early next year" ([GitHub, 2026-11-05](https://github.blog/engineering/architecture-optimization/inside-githubs-new-git-storage-architecture/)). The scaling problem is partly being solved upstream.

**Decision.** Keep GitHub as the system of record: PRs, reviews, merge queue, App identity. That is where humans review and where the reference factory's gates live.

**Reads**, added in order and only as measurement demands:

1. **Checkout baked into the per-repo runner snapshot**, rebuilt on a clock. The snapshot build is the only full clone, and each run does a delta `git fetch`.
2. **Shared git object cache on EFS** (alternates or `--reference`) to shrink the delta further.
3. **In-VPC read mirror**, only if delta fetches still hit GitHub limits. Prefer a plain bare repo on EFS updated from push webhooks, or a lightweight git server, over CodeCommit. Consider CodeCommit only if managed IAM-authenticated access is worth it **and** it passes a fetch benchmark.

**S3 bundles** are not a primary read path, because a static bundle is always stale. Use them as snapshot-build input, so the builder doesn't hit GitHub, and for moving a run's commits out of the sandbox to the push step.

**Writes** are the real wall at high merge rates, and no mirror helps them:

- Push from a step outside the sandbox (§8.1).
- Use GitHub's merge queue, with a **rework** task for conflicts and queue ejections.
- Run a branch-reaper task.
- Budget pushes and PR writes in the resource manager (§5).

**Trade-off:** mirrors and snapshots add staleness that a rework task must absorb, and a mirror is another system to keep in sync.

**Hypothesis check.** "CodeCommit as a mirror for very busy factories" is **unproven**. It is now commercially viable again (GA), but it has no published throughput quotas. First-party evidence (Anthropic) says git mirroring fleets themselves become the operational problem at high merge rates.

## 5. Orchestrator

**Candidates**

- **Step Functions Standard.** Runs up to 1 year, with up to 1,000,000 open executions per account and Region. History is capped at 25,000 events and payloads at 256 KiB. `StartExecution` refills at 300 per second in the large Regions (bucket 1,300). State transitions refill at 5,000 per second in us-east-1, us-west-2 and eu-west-1, and 800 per second elsewhere. Task-token calls (`SendTaskSuccess`, `SendTaskHeartbeat`) refill at 500 per second ([Step Functions quotas](https://docs.aws.amazon.com/step-functions/latest/dg/service-quotas.html)). Distributed Map runs up to 10,000 parallel child executions, dispatching Standard children at up to 100 per second. Express workflows are capped at 5 minutes, which is too short for runs. AgentCore exposes an `InvokeHarness` state in Step Functions for harness-based agents ([AgentCore harness](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness.html)).
  - *Good at:* the per-run state machine (claim → mint token → start runner → wait on callback → push → open PR → hand off), retries, timeouts, and a durable audit trail (history kept 90 days).
  - *Not:* a scheduler. It has no queue priority, no fair share and no resource accounting.
- **AWS Batch.** Job queues default to FIFO. Attaching a scheduling policy turns on **fair share**, with `weightFactor` per share identifier ("0.125 … are assigned eight times the compute resources"), `shareDecaySeconds` (minimum 600) and `computeReservation` to keep one share from taking everything ([Batch fair-share](https://docs.aws.amazon.com/batch/latest/userguide/fair-share-scheduling.html)). **Resource-aware scheduling** with *consumable resources* lets jobs declare non-compute resources ("3rd party license tokens … the need to throttle calls to a third-party API"), and Batch runs a job "only when all the required consumable resources are available" ([Batch resource-aware scheduling](https://docs.aws.amazon.com/batch/latest/userguide/resource-aware-scheduling.html)). Limits: 50 job queues, 3 compute environments per queue, `SubmitJob` 50 TPS, 1,000,000 jobs in SUBMITTED, 30 KiB job payload. **Quota management with preemption** exists, but "is only supported for job queues connected to a `SAGEMAKER_TRAINING` service environment" ([Batch quotas](https://docs.aws.amazon.com/batch/latest/userguide/service_limits.html); [quota management](https://docs.aws.amazon.com/batch/latest/userguide/quota-management.html)).
  - *Good at:* YARN-like queueing, fair share across teams, priority, and counting scarce things.
  - *Not:* able to target AgentCore. Jobs run on ECS, EKS or Fargate compute environments, there is no preemption for container jobs, and consumable resources are static counts, not per-minute token rates.
- **EventBridge Scheduler.** Clock triggers (ratchet, architecture, snapshot rebuild).
- **ECS or EKS with your own scheduler** (for example Kueue or Volcano on EKS, or a custom controller). Full control, full operational burden. Not evaluated in depth.

**Which gives YARN-like behavior?** Only Batch, and only when the runner is a Batch job. Two workable patterns:

1. **Lightweight (recommended to start).** SQS fair queue (fairness per team) → an admission-controller Lambda that takes a DynamoDB counter or semaphore per scarce resource (Bedrock model and Region concurrency, GitHub write budget, CI slots) with conditional updates → `StartExecution` of the per-run Step Functions workflow. Release happens in the workflow's `finally` path, with a TTL sweeper for crashed runs, which avoids the forgotten-lock failure Cursor saw. **(inference)**
2. **Batch-native (evaluate when several teams contend).** One fair-share queue per factory. Each run is a Batch job that holds consumable resources (`opus-us-east-1-slots: 1`, `github-write-slots: 1`). A small Fargate "launcher" job drives the runner session and holds the Batch resource for the session's lifetime. **(inference)** The idle cost is small: a 0.25 vCPU / 0.5 GB Fargate task costs about 1¢ per hour at published Fargate rates (not re-checked). The real costs are Batch's scheduling latency, often tens of seconds, which is bad for runs a human waits on, and `SubmitJob` at 50 TPS. Consumable resources also remain static counts, not TPM rates. Untested.

**LLM token budgets.** No AWS orchestrator reads Bedrock TPM. The controls that exist:

- Per-model TPM quotas per Region. A request reserves `input + max_tokens` up front. Output for Opus 5.5 is charged at 10x against quota. Cache reads are free against quota ([token burndown](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html)).
- Service tiers. The on-demand quota "is shared across the priority, default, and flex service tiers". Reserved capacity is separate, with a minimum of 100,000 input TPM and 10,000 output TPM ([Bedrock service tiers](https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html)). Claude Code sends `ANTHROPIC_BEDROCK_SERVICE_TIER` on every Invoke request ([Claude Code on Bedrock](https://code.claude.com/docs/en/amazon-bedrock)).
- Model throttles show up in Bedrock CloudWatch metrics, which the admission controller can read to shrink its semaphore. **(inference)**

**Decision: pattern 1, a small custom resource manager.** YARN and Ray are placement schedulers. With managed sandboxes, AWS does placement, so the factory needs only the queueing-and-admission half of YARN. The scarce resources are budgets:

- Bedrock TPM per model and Region (the tightest)
- runner launch rate (5 per second default) and the account memory quota (800 GB default)
- the GitHub write budget
- CI slots
- dollars per team

Design:

1. **Queues.** One SQS fair queue per priority class (human-waiting, normal, background), with `MessageGroupId` set to team or repo so that one team can't starve the others.
2. **Admission controller (Lambda).** It drains higher-priority queues first, and starts a run only if it can reserve **every** budget the run needs, using DynamoDB conditional updates. Each run's token budget is estimated from its task type: implement costs more than review.
3. **Adaptive TPM.** TPM is a rate, not a count, so the controller treats it as a token bucket. It shrinks the bucket on Bedrock throttle metrics and grows it back slowly (AIMD). **(inference)**
4. **Step Functions Standard, one execution per run.** It handles steps, retries, timeouts and the audit trail, and releases budgets on every exit path. A TTL sweeper reclaims budgets from crashed runs.
5. **Bedrock service tier per task** instead of preemption: `priority` for human-waiting runs, `flex` for background ones. Nothing preempts a started run. That is acceptable, because killing a run wastes the tokens it has already spent.

Keep the budget model behind an interface, so that **pattern 2 (Batch with launcher jobs)** can take over fair share when several teams share the factory and need weighted shares with decay. That is the hardest part to hand-write correctly. Ray or YARN on EKS makes sense only if the runners move onto EKS, which brings placement back.

**Trade-off:** pattern 1 is code you own. Pattern 2 is managed scheduling at the cost of latency and a launcher hop.

**Hypothesis check.** "Batch and Step Functions have some YARN characteristics" is **partly right.** Batch has the scheduler semantics (fair share, priority, consumable resources), but they are bound to Batch's own compute and lack container preemption. Step Functions has none of them. It is the right per-run workflow and audit layer, not the scheduler.

## 6. Runner

**AgentCore Runtime, microVM compute type** ([quotas](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html); [how it works](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-how-it-works.html); [pricing](https://aws.amazon.com/bedrock/agentcore/pricing/)):

- **Isolation.** Each session "runs in a dedicated microVM with completely isolated CPU, memory, and filesystem". On termination, "the entire microVM is terminated and memory is sanitized". That matches the reference's "disposable runner".
- **Lifetime.** The maximum session duration is 8 hours. Idle timeout defaults to 15 minutes and can be adjusted up to 8 hours. Async jobs also run up to 8 hours. A synchronous request times out after 15 minutes, so long runs must use the async or background pattern with `/ping` status.
- **Size.** By default every session gets 2 vCPU and 8 GB and "can't burst above the default allocation". That default is what the [SA sandbox guide] lists as "fixed". Larger sessions are possible only on V2, and only with a **committed-baseline resource configuration**. The largest one has an 8 GB / 2 vCPU baseline that bursts to 32 GB / 8 vCPU, with a 32 GB disk. You pay for the baseline for the whole session, even while the agent waits on the model. Images can be up to 2 GB on V1 or 10 GB on V2 (re-verified 2026-12-01: [how it works, resource configurations](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-how-it-works.html#runtime-v2-resource-configurations); [quotas](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html)). **(inference)** A build plus a browser plus Postgres will likely need the 4096 or 8192 tier, which takes away part of the "CPU is free while it waits" cost advantage.
- **Scale.** 5,000 active sessions in us-east-1 and us-west-2, 2,500 elsewhere (adjustable). **25 new sessions per second** per account (adjustable). The data plane allows 1,000 TPS.
- **Shell access.** `InvokeAgentRuntimeCommand` (1–3,600 s timeout) and an interactive command shell, which is useful for orchestrator-side steps such as `git push` that should run with credentials the agent never saw. **(inference)** Commands run "with the same privileges as the agent", so this separates *when* credentials are present, not *who* can reach them.
- **Storage.** Managed session storage is **in preview** and capped at **1 GB per session** and about 100,000–200,000 files. That is too small for a repo plus `node_modules`. Use EFS or S3 Files mounts or the ephemeral disk instead.
- **Cost shape.** V1 costs $0.0895 per vCPU-hour and $0.00945 per GB-hour. V2 consumption pricing is $0.1276 per vCPU-hour and $0.0169 per GB-hour. CPU "scales to zero during I/O wait", which covers LLM calls. Memory is billed while held, and V2 reclaims idle memory after 120 seconds. Billing is per second. The pricing page shows no Region label on these rates. A coding agent spends most wall time waiting on the model, so this cost shape suits it.
- **Docker inside a microVM: not supported.** The [SA sandbox guide] marks Docker-in-Docker and OS-level access (root, eBPF, FUSE) as unavailable on AgentCore Runtime and Code Interpreter. AWS docs document container builds only on Instances in PRIVILEGED mode. The reference factory needs a database per run. On microVMs that means running Postgres as a plain process baked into the snapshot **(inference)**. Testcontainers-style workflows need Instances or Lambda MicroVMs.
- **Network and credentials.** Egress is PUBLIC or VPC mode, and the policy is set per runtime, not per session. There is no native domain allow-list. You can't block the microVM metadata service, so code in the session can reach the execution role's credentials. Unit 42 showed an SSRF that reached IAM credentials because the Runtime's metadata service answered without a session token. Zenity reported theft of an agent's temporary credentials. Both are from [SA sandbox guide], Appendix C. Treat everything the execution role can reach as reachable by agent-written code.

**AgentCore Runtime, Instances compute type** ([Instances](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-instances-how-it-works.html); [privilege mode](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-instances-privilege-mode.html)):

- EC2 managed instances in your account, with sessions up to 14 days. A session is "an isolated EC2 instance". The first invocation includes instance provisioning, so it is slower.
- EBS volumes persist across session stop and resume, which suits warm workspaces and caches.
- PRIVILEGED mode means "the same privileges as a container started with `docker run --privileged`", with one agent per session.
- Pricing is your EC2 rate plus a management fee. The pricing page examples use 12%; the page does not state the general percentage.

**AgentCore harness.** A GA, managed agent loop "powered by Strands Agents", with filesystem and shell, at no extra charge ([harness](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/harness.html)). The reference factory's agent is Claude Code driven by Sandcastle. Harness is not a drop-in for it, but it could be a cheaper path for simple tasks such as triage or explore. **(inference)**

**AgentCore Code Interpreter.** 2 vCPU and 8 GB, a 10 GB disk, up to 8 hours async, 1,000 concurrent sessions. It is a tool sandbox, not a full dev environment ([quotas](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html)). It allows no custom image, only Python, JS and TS, no Docker, and no pause or resume. Its "Sandbox" network mode still resolves DNS, and Unit 42 used that DNS as a two-way tunnel [SA sandbox guide]. Use it, if at all, as a tool inside a run.

**Lambda MicroVMs, the selected runner** (announced June 2026 per the [AWS News Blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/); [Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html); [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html); details from [SA sandbox guide] unless linked):

- **Isolation and image.** Each MicroVM is a Firecracker VM built from your `Dockerfile`. `create-microvm-image` builds and starts the app, then snapshots its initialized memory and disk. Each `run-microvm` call restores that snapshot, starting in about 1–3 s.
- **Size.** Baseline memory runs from 0.5 to 8 GB, with proportional CPU that bursts automatically up to 4×, to 32 GB / 16 vCPU. Disk is 32 GB. It supports ARM64 and x86_64, with no GPU.
- **Docker and OS access.** Docker-in-Docker, elevated privileges, eBPF and FUSE are all supported. This is the deciding difference from AgentCore microVMs for a factory whose checks run a database or Testcontainers.
- **Lifecycle.** Suspend and resume preserve memory, disk and processes, and idle policies can suspend automatically and resume on request. While suspended you pay storage rates only, with no compute charge. The **8-hour hard cap counts suspended time** and can't be raised. There is no snapshot fork.
- **Network.** Egress is **open to the internet by default**. Restricting it requires a Lambda Network Connector into a VPC, plus security groups, NACLs and a firewall or proxy. There is no VPC-only mode and no domain allow-list. Ingress goes through a dedicated HTTPS endpoint per MicroVM with a port-scoped JWE token. There is a WebSocket shell (`SHELL_INGRESS`).
- **Identity.** Builds and execution use separate IAM roles. As with AgentCore, agent code can reach the execution role's credentials.
- **Quotas and cost.** `RunMicrovm` defaults to **5 TPS** (adjustable), with 800 GB of total memory (2,048 GB in the large Regions). It runs in 14 Regions. Compute is billed per second, plus snapshot storage and data transfer, with no Spot or Savings Plans. CPU and memory metrics require installing the CloudWatch agent.
- **Integration.** It is a native sandbox provider for Claude Managed Agents and the OpenAI Agents SDK. The orchestrator either owns the agent loop and calls tools in the VM, or runs Claude Code inside the VM. This is the closest AWS analogue to the E2B or Modal sandboxes in RUNNERS.md.

**Alternatives**

- **Agent Sandbox on EKS** (a Kubernetes SIG project) with AWS Nitro Sandboxes as the runtime class. It offers default-deny NetworkPolicy per pod, Pod Identity, any node size, GPUs, and no session cap. Its operational burden is high, and K8s scheduling and etcd become the bottleneck at thousands of creations per second. Decoupled schedulers (Agent Substrate, AgentENV) fix that with snapshot-based multiplexing, but they are pre-1.0 and not AWS-supported [SA sandbox guide]. Revisit if the factory outgrows the managed options' quotas or needs per-sandbox egress policy.
- **ECS on Fargate.** 20 GiB ephemeral storage by default, up to 200 GiB ([Fargate storage](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-storage.html)). It is task-per-run with no snapshot restore, so cold start includes image pull. It also works as Batch compute.
- **CodeBuild.** Builds run up to 2,160 minutes (36 hours). Concurrent-build defaults are low (1 per compute type in the table, raisable) ([CodeBuild quotas](https://docs.aws.amazon.com/codebuild/latest/userguide/limits.html)). A good pool for the "full CI" step, kept separate from the agent runner.
- **Lambda functions.** Up to 30 minutes (90 minutes on Managed Instances for async), 10 GB memory and `/tmp` ([Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)). Use them for glue: webhook verification, admission control, push and PR steps. They are too short for implement runs. This is a recent change: older references say 15 minutes.

**Decision: one sandbox implementation, Lambda MicroVMs**, for every task type.

| | AgentCore Runtime | Lambda MicroVMs | Nitro Sandboxes on EKS |
| --- | --- | --- | --- |
| Docker / per-run DB | ❌ | ✅ | ✅ |
| Max size | 2 vCPU / 8 GB, or 8 / 32 with a committed baseline | Bursts to 16 vCPU / 32 GB, 32 GB disk | Any node size |
| Operations | Managed | Managed | You run EKS, nodes, upgrades |
| Cost while waiting on the model | CPU free during I/O wait | Baseline billed while running; suspended = storage only | Idle nodes still cost |
| Max lifetime | 8 h | 8 h, including suspended time | No hard limit |
| Egress control | Per runtime, through your VPC | Open by default; Network Connector into your VPC | Per pod (NetworkPolicy), the best of the three |
| Default launch rate | 25/s | 5/s (adjustable) | Limited by the K8s scheduler and etcd |

- **Why not AgentCore Runtime:** no Docker rules it out as the *only* runtime. Testcontainers, docker compose and per-run databases are common in the repos a factory will touch. Its strengths (free CPU during waits, observability integration) don't outweigh that. AgentCore Observability still works, since it accepts traces from outside Runtime through ADOT.
- **Why not Nitro Sandboxes on EKS:** it has the best egress control and no lifetime cap, but brings EKS operations, capacity planning, idle-node cost and K8s scheduling ceilings at high launch rates. Revisit it if Lambda MicroVMs' limits bite, or if the team already runs EKS well.

**What the decision commits us to:**

- **Runner interface:** start run, exec, fetch commits (bundle to S3), suspend, terminate. Keeping the interface thin keeps Nitro Sandboxes on EKS a fallback rather than a rewrite.
- **Per-repo snapshot** from a `Dockerfile` (checkout, dependencies, browser, Postgres), rebuilt on a clock.
- **Every run under 8 hours, including suspended time.** Long tasks checkpoint by pushing a branch, and a follow-up run continues from it. That matches the reference's short, memory-less runs. The AgentCore Instances route for longer runs is dropped.
- **Egress through a Network Connector** into the egress VPC (DNS Firewall plus Network Firewall or proxy). This is mandatory, because egress is open by default.
- **Quota increases requested early.** The defaults, 5 launches per second and 800 GB of account memory (about 100 sandboxes at 8 GB), are inputs to the resource manager (§5).
- **CloudWatch agent baked into the image** for CPU and memory metrics.
- Full CI stays on CodeBuild or the git host's CI, capped per run as Stripe does.

**Gate: a one-day spike before committing.** The service is new (June 2026), and many details above come from the [SA sandbox guide] rather than hands-on testing. On the reference repo:

- build a snapshot with its dependencies
- confirm Docker and Postgres run inside it
- measure start-from-snapshot latency and cost per run
- check how long quota increases take

**Trade-off:** a hard 8-hour lifetime with no override, a low default launch rate, egress that has to be closed off deliberately, and a new, AWS-only API.

**Where the agent harness runs.** The [SA sandbox guide] contrasts two patterns. In "agent and tools inside the sandbox", Claude Code runs in the VM: simplest, lowest latency, one filesystem, but secrets inside are exposed and the agent's state dies if the VM crashes. In "tools only", the harness runs outside and sends commands in: smaller blast radius, the agent survives a sandbox crash, and auditing happens at the boundary. The guide recommends the first for coding agents and the second for sensitive credentials and production scale. A factory is both. **(inference)** Start with the agent inside, which is what the reference factory does. Get most of the "tools only" benefit by keeping credentials out (push from a separate step) and logging at the egress proxy.

**Hypothesis check.** "AgentCore Runtime as runner" is **not adopted.** It is isolated, disposable and billed for active CPU, but its microVMs can't run Docker. Above 2 vCPU / 8 GB it needs a committed baseline, which erodes the cost advantage for heavy runs. Lambda MicroVMs serve every task type with one implementation.

## 7. Observability

**Facts** (re-verified 2026-12-01):

- **AgentCore Observability** sits on CloudWatch and needs a one-time **CloudWatch Transaction Search** setup. It accepts agents hosted outside AgentCore Runtime if they use "either the ADOT SDK or the AWS Lambda Layer for OpenTelemetry", with `AGENT_OBSERVABILITY_ENABLED=true`, an agent log group, and OTLP headers naming it. Its GenAI views expect GenAI semantic-convention spans, which frameworks such as Strands, LangChain and CrewAI emit natively, or which come from OpenInference, OpenLLMetry, OpenLit or Traceloop ([configure](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/observability-configure.html)).
- **Claude Code** exports three OTel signals ([Claude Code monitoring](https://code.claude.com/docs/en/monitoring-usage)):
  - **Metrics:** `claude_code.token.usage` (input, output, cacheRead, cacheCreation) and `claude_code.cost.usage` (USD), tagged by `model`. Also session, commit, PR and lines-of-code counts.
  - **Events,** exported as logs: `claude_code.api_request` (tokens, cost, duration), `api_error`, `tool_decision` and `tool_result` (tool name, success, duration).
  - **Traces:** beta and off by default (`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`). Spans are `claude_code.interaction` → `llm_request` / `tool` → `tool.execution`. Only a few attributes are GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`, …). Other names use the `claude_code.*` namespace.
  - Prompts, tool details and responses are redacted unless opted in (`OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_USER_PROMPTS`, …).
  - Custom attributes come from `OTEL_RESOURCE_ATTRIBUTES`.
  - Auth is limited to static or helper-generated headers and mTLS. There is no SigV4, so something else has to sign requests to CloudWatch.
- **Lambda MicroVMs** send stdout and stderr to CloudWatch Logs, and record CloudTrail management and data events (`RunMicrovm`, token issuance). CPU and memory metrics need an agent in the image [SA sandbox guide].
- **Cost.** Charged at CloudWatch rates. The AgentCore pricing example uses $0.35 per GB for span ingestion and $0.50 per GB for event logs; these are example figures, not a rate table ([pricing](https://aws.amazon.com/bedrock/agentcore/pricing/)).

**Decision.** CloudWatch is the backend, and the factory owns the views. There are four layers:

1. **Collector service in the egress VPC.** An ADOT Collector on Fargate receives OTLP from sandboxes over the Network Connector, and is allow-listed in the egress policy. It exports metrics (EMF), logs and traces to CloudWatch, with Transaction Search on, using **its own** IAM role. The sandbox holds no AWS credentials for telemetry, so the execution role stays at Bedrock invoke plus cache read (§8.1). The collector is also where to fan out to another platform later (for example Langfuse, per the reference OBSERVABILITY-PLATFORMS.md) without touching runners. Trade-off: one more always-on service.
2. **Run-level view (factory layer)**, built from out-of-sandbox data. The reference has none of this, and it matters most:
   - One record per run in the run ledger: ticket, task, repo, runtime, tokens, cost, outcome, PR link.
   - Step Functions execution history.
   - Resource-manager metrics: queue depth per priority class, budget utilization, admission wait time.
   - Bedrock throttles, and runner launch throttles and quota usage.
   - Alarms: stuck runs (missed heartbeat), throttle storms, cost per run over budget, claim conflicts. Each alarm is a **ticket source**, per the reference skill ("factory run failed" → fix task).
3. **In-run agent telemetry.** Claude Code runs with `CLAUDE_CODE_ENABLE_TELEMETRY=1`, OTLP to the VPC collector, and `OTEL_RESOURCE_ATTRIBUTES=run_id=…,ticket=…,task=…,repo=…` set at run start, so every metric and event joins the run record. Tool details are on for audit, as the [SA sandbox guide] asks to log every command and tool call. Prompt and response logging is off by default, for privacy and ingestion cost. Traces are on (beta) for debugging.
4. **Sandbox and security layer.** MicroVM stdout and stderr, CloudTrail (`RunMicrovm`, token issuance), Route 53 Resolver DNS Firewall logs, and Network Firewall or proxy logs (blocked egress is an alarm). For host metrics, a small OTel collector in the image with a host-metrics receiver exports over the same OTLP path, so no credentialed CloudWatch agent is needed. **(inference)**

**Trust boundary.** Telemetry from inside the sandbox is **untrusted**: a prompt-injected agent can forge or suppress it. Use it for debugging and insight only. Budgets, billing and audit come from sources the agent can't write: the resource manager's reservations, Bedrock's own CloudWatch metrics (split per task with an application inference profile per task), CloudTrail, and firewall logs. **(inference)**

**AgentCore Observability's role.** It is optional. Point Claude Code's spans at an agent log group with the documented headers, and check during the runner spike how much of the GenAI dashboard fills in. Don't depend on it.

**Unverified:** whether Claude Code accepts an inbound W3C `traceparent` so its spans nest under the Step Functions trace. Joining on `run_id` works either way.

**Hypothesis check.** "AgentCore Observability" is **partly right.** CloudWatch is the right backend. But with Lambda MicroVMs and Claude Code, AgentCore's GenAI views are a bonus, not the foundation, and the run-level view has to be built by the factory.

## 8. Cross-cutting services

- **Bedrock access and quotas.** These are the scarcest shared resource (see §5). Request TPM increases per model and Region early, since increases are prioritized for accounts already consuming their quota. Use cross-Region or global inference profiles for headroom. Claude Code on Bedrock defaults its primary model to Opus 5.5, so pin models per task deliberately ([Claude Code on Bedrock](https://code.claude.com/docs/en/amazon-bedrock)). The reference factory bills a Claude subscription through `CLAUDE_CODE_OAUTH_TOKEN`. Moving to Bedrock changes both billing and the quota surface.
- **Identity and secrets.** Keep a GitHub **App** (not a PAT) private key in Secrets Manager. A Lambda step in the workflow mints a short-lived installation token per run and uses it only for push, PR and label steps, which preserves the reference's "no token in the agent's step" rule. AgentCore Identity offers outbound OAuth and API-key credential management, and lists GitHub as a supported service ([how it works](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-how-it-works.html)). Whether that keeps tokens out of reach of agent-executed code is **unverified**.
- **IAM isolation.** Give each task its own runtime execution role (least privilege, attributable in CloudTrail, the basis for cost attribution). V2 session pinning binds a session to its user identity.
- **Network.** Run in VPC mode with egress controls. Stripe isolates devboxes "from production and the internet" so that agents can run without permission prompts. §8.1 covers what that takes on AWS.
- **Not done here.** No ARCC or security-governance review was run for this research. Do one before you write any CDK.

### 8.1 Sandbox threat model

The [SA sandbox guide] lists eight threats. Only one of them, isolation escape (H3), is handled by choosing a microVM runner. The others are network, identity, data, tool and resource controls you add yourself, on any runtime. Its incident review of April–October 2026 found over-privilege (H5) or outbound access (H1) in 10 of 12 incidents. A coding factory falls under the guide's "AI-generated code execution" use case, which requires an isolated kernel, default-deny egress with an allow-list (for example, package registries only), no ambient credentials, no shared storage, a fresh environment per run, and CPU, memory and time limits.

What that means for this factory:

| Threat | Control in this design |
| --- | --- |
| H1 outbound access | All runners in VPC mode or behind a Network Connector. Route 53 Resolver DNS Firewall plus AWS Network Firewall or an egress proxy with an allow-list: the git host, package registries, Bedrock endpoints and the in-VPC OTel collector. Security groups and NACLs can't filter by domain, and DNS Firewall alone doesn't block direct-IP connections. No AWS managed sandbox has a per-session domain allow-list, so policy is per runtime or VPC. Use separate runtimes or VPCs for different trust levels. |
| H2 metadata credentials | You can't block the metadata service on AgentCore or Lambda MicroVMs, so assume the execution role is exfiltrable. Grant it only Bedrock invoke for the task's inference profile and read access to its cache prefix. |
| H5 over-privilege | One role per task. **GitHub tokens never enter the sandbox.** A separate Lambda or Step Functions step fetches the diff or bundle and does push, PR and labels with a per-run GitHub App token. Commits leave the sandbox as a git bundle to S3. |
| H4 cross-run leakage | Fresh session per run. Per-repo EFS access points (own POSIX UID and root) for caches, read-only where possible. Never seed snapshots with secrets, and regenerate randomness and tokens after restore. |
| H7 third-party code | `npm ci` against a pinned lockfile. Allow only the registry. Bake install-time scripts into the snapshot build, not the run. The guide's example is a self-propagating npm `preinstall` worm that carried valid SLSA provenance. |
| H8 runaway cost | Step Functions timeout per task, a token budget per run in the admission controller, and session idle timeouts. |
| H6 prompt injection | Ticket text is untrusted input. Allow-list the agent's tools, and require human merge, as the reference already does. |

## 9. Proposed architecture (v0)

```
 GitHub (Issues, PRs, merge queue)  <-- humans file, comment, review, merge
   | webhooks (signed)                         ^ push / PR / label / comment
   v                                           | (GitHub App token, minted per run)
 API GW + Lambda (verify sig) -> EventBridge bus
   |                    \--> EventBridge Scheduler (clock tasks: ratchet, snapshot rebuild)
   v
 SQS fair queues, one per priority class: human-waiting | normal | background
   (MessageGroupId = team/repo)   [DLQ]
   v
 Admission controller / resource manager (Lambda)
   - DynamoDB run ledger: conditional put on (ticket, task, generation) => claim
   - DynamoDB budgets, all reserved or none: bedrock TPM per model/region (adaptive, AIMD on throttles),
     runner launch rate + memory quota, github-writes, ci-slots, $ per team
   - later: AWS Batch fair share + Fargate launcher jobs, behind the same interface
   v
 Step Functions Standard, one execution per run
   claim -> start runner (async, run_id as traceparent)
         -> wait for task token (agent heartbeats, SendTaskSuccess)
         -> fetch diff/bundle from runner -> mint GitHub token (outside sandbox)
         -> push branch agent/<ticket>-<run_id> -> open draft PR -> emit "review" event
         -> release semaphores, update ledger, comment on ticket
   v
 Runner interface -> Lambda MicroVM, all task types (< 8 h incl. suspended; checkpoint = push a branch)
   - per-repo snapshot from Dockerfile: checkout + deps + browser + Postgres, rebuilt on a clock
     (snapshot build seeded from an S3 git bundle; runs do a delta git fetch)
   - Claude Code on Bedrock (model and service tier per task, app inference profile per task)
   - EFS access points: package cache, git object cache (per repo)
   - commits leave as a git bundle to S3; no GitHub credentials inside
   - execution role = Bedrock invoke + cache read only
   v Network Connector
 Egress VPC: DNS Firewall + Network Firewall / proxy (allow: git host, registries, Bedrock, OTel collector)
   v
 OTLP (Claude Code metrics, events, beta traces; run_id/ticket/task/repo as resource attributes)
   -> ADOT Collector on Fargate in the egress VPC (own IAM role)
   -> CloudWatch: metrics (EMF), Logs, Transaction Search spans
 Run-level view from out-of-sandbox sources: run ledger, Step Functions history,
   resource-manager metrics, Bedrock + runner throttles, CloudTrail, firewall logs
   alarms -> ticket source ("factory run failed")
```

This reproduces every behavior from §1. The concurrency group becomes the ledger claim. The label chain becomes events. The run page becomes Step Functions history plus traces. And it adds what the reference lacks: fairness, budgets, and snapshot-based cold start.

## 10. Hypothesis scorecard

| AGENTS.md hypothesis | Verdict | Why |
| --- | --- | --- |
| A traditional tracker hits scale or concurrency problems; SQS or Kinesis may help | Partly right | The tracker's API write limits and non-atomic claims break, not its ticket volume. SQS helps as dispatch, lease and fairness. Claims need DynamoDB conditional writes. Kinesis is a poor fit for claiming. |
| CodeCommit as a mirror for very busy factories | Unproven | GA again (2025-11-24), but no published git throughput quotas and a 1,000-open-PR cap. Anthropic found mirror fleets hard to run. Snapshots and caches attack the same load more directly. |
| Orchestrator should be YARN-like; Batch or Step Functions | Partly right | Batch has fair share, priority and consumable resources, but on its own compute. Step Functions is a workflow engine without scheduling. Neither understands Bedrock TPM. |
| Runner: AgentCore Runtime | Not adopted | MicroVMs can't run Docker, and sessions above 2 vCPU / 8 GB need a committed baseline. Lambda MicroVMs (Docker, burst to 16 vCPU / 32 GB, suspend and resume) were chosen as the single runner. |
| (Missing) Sandbox security | New | Compute isolation covers one threat in eight. Egress allow-listing, metadata credential exposure and keeping push tokens out of the runner are design work on every AWS option. |
| Observability: AgentCore Observability | Partly right | CloudWatch is the backend, through a VPC OTel collector. AgentCore GenAI views are optional, because the runner is Lambda MicroVMs and Claude Code only partly follows GenAI semantic conventions. The run-level view is built by the factory from out-of-sandbox data. |
| (Missing) LLM quota as the shared resource | New | Per-model TPM with up-front `max_tokens` reservation and 10x output burndown on Opus 5.5 makes Bedrock the first resource to schedule. |

## 11. Open questions

Resolved by the 2026-12-01 decisions:

- ~~Does Docker work inside an AgentCore microVM?~~ No [SA sandbox guide]. Moot now, since Lambda MicroVMs are the runner.
- ~~Lambda MicroVMs or AgentCore microVMs?~~ Lambda MicroVMs, as the single implementation (§6). The spike is the remaining gate (question 1 below).
- ~~Push from inside the sandbox or from a separate step?~~ A separate step (§8.1). Commits leave the sandbox as a git bundle to S3.
- ~~Is CodeCommit worth benchmarking as a mirror?~~ Deferred. A mirror is the third step of the read-path sequence (§4), and a plain bare repo or git server is preferred.

Still open:

1. ~~**Runner spike (gate).**~~ Passed 2026-12-02: see ADR-0005 and `spike/runner-microvm/README.md`. Egress needs a NAT-gateway connector (the service-managed Elastic IP mode failed), and the `RunMicrovm` rate increase is a support case. Still open from the original question: OTLP to the VPC collector and the AgentCore GenAI dashboard. On the reference repo, with Lambda MicroVMs: snapshot size against the 32 GB disk, Docker plus Postgres inside the VM, start-from-snapshot latency, cost per run, and how long quota increases (launch rate, account memory) take. Also check that OTLP flows from the VM through the Network Connector to the VPC collector, and how much of the AgentCore GenAI dashboard Claude Code's spans fill in.
2. What scope do GitHub's secondary content-creation limits apply to: per user, per App, or per installation? How many content-creating calls does a full implement → review → rework chain make? Measure on the reference workflows. The answer sizes the GitHub write budget.
3. How should the resource manager estimate a run's token budget per task type, and tune AIMD on Bedrock throttles? What counts as "reserved" while a run is mid-flight?
4. At what point does Batch fair share (with Fargate launcher jobs) beat the hand-written resource manager? Measure Batch's scheduling latency for human-waiting runs.
5. Does a shared git object cache on EFS hold up under hundreds of concurrent runners? How stale can a snapshot be before rework runs dominate?
6. Does Claude Code accept an inbound W3C `traceparent` so its spans nest under the Step Functions trace? Should the collector map `claude_code.*` attributes to GenAI semantic conventions?
7. When should the factory stop running PR review on GitHub? Anthropic built its own review surface (Antique). Is there a scale at which that becomes necessary?
8. What security-governance (ARCC) guidance applies to webhook ingress, GitHub App key handling and runner egress before any CDK is written?
9. Can one egress VPC (through Lambda Network Connectors) with DNS Firewall and Network Firewall serve all runners, or do different trust levels (repos, tenants) need separate VPCs, given there is no per-sandbox domain allow-list?
10. Where should the agent harness run? Inside the sandbox (as the reference does, and the starting point), or outside it, sending tool calls in the "tools only" pattern, for crash resilience and boundary auditing at scale?
11. Did CodeCommit Git LFS ship in Q1 2026? This only matters if step 3 of the read path is reached and CodeCommit is chosen.
12. **Tiered auto-merge (future).** Today, Autonomous is set per Target repo. Later, classify each PR (for example by risk, paths touched or change type) so that some PRs auto-merge and others need human review. Constraint carried over from the 2026-12-01 grilling: the classification must come from a source the agent can't influence. That rules out the PR's own content and anything editable on the PR branch, the same rule as the Check recipe (ADR-0003). See `GLOSSARY.md` (Autonomous).
