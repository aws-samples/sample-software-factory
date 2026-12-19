# Design notes: the upstream design against our pilot (AIF-106)

Status: 2026-12-19. Written from the fork at `origin/main` `90fa68b`. Nothing here is deployed or measured by us. Every statement points at the file it comes from. A pointer is `path:line` from the repo root. "PLAN" means [PLAN.md](PLAN.md), and "AIF-nnn" means a row in [ROADMAP.md](ROADMAP.md).

Read for this note: `docs/design/README.md` and `01`–`07`, `docs/adr/0001`–`0020`, `docs/research/findings.md`, `docs/research/enterprise-cto-review.md`. Where the design docs and the code disagree, the code was read too, and the note says so.

## Summary

1. **The design docs list 3 stack parameters, but the stack has 7.** `docs/design/01-architecture.md:113-120` names `TargetRepo`, `AdminRoleArn` and `GitHubAppId`. The code also defines `AlarmEmail` (`infra/operational-alarms.ts:143-148`), `BedrockSpendAlarmUsdPerHour` (`infra/bedrock-spend-alarms.ts:42-47`), `OpusInferenceProfileSource` and `SonnetInferenceProfileSource` (`infra/inference-profiles.ts:19-22`). Section 11 has the full list.
2. **The region is hard-coded in three places.** `infra/app.ts:9` pins us-west-2. `infra/microvm-runner.ts:42` puts `bedrock-runtime.us-west-2.amazonaws.com` on the DNS Firewall allow-list. The inference-profile parameters default to `us.` cross-region profiles (`infra/inference-profiles.ts:20-21`). If AIF-001 picks another region, all three need a code change and a review. A deploy parameter cannot change them.
3. **The Runner is built for Node repos.** Runs can reach only `registry.npmjs.org` on the internet (`infra/runner-egress-firewall.ts:25`, `docs/design/06-security.md:114`). The image ships Node 22 and runs `npm ci` unless the repo has `.factory/setup.sh` (`runner/image/Dockerfile:13,48`). The default Protected paths and test globs are Node-shaped (`src/core/target-repos.ts:87-105`). So the pilot repo choice (AIF-004) decides whether we need an egress or registry change.
4. **The upstream owner accepted the residual risks for their account, not for ours.** `docs/design/06-security.md:137-148` lists 8 accepted risks, with acceptance dates from 2026-12-03 to 2026-12-06 (`docs/adr/0005-lambda-microvms-are-the-runner.md:41,54`). Our owner has to accept them again before the first agent Run (decision D4).
5. **The PLAN's intake-tie risk is fixed in our fork.** PLAN §4 asks us to "confirm the fix is in our fork". It is: `docs/adr/0007-polls-read-from-a-cursor-in-the-ledger.md:8` (#37), with a regression test at `test/core/intake.test.ts:254`.
6. **PLAN Phase 5 step 2 needs no registry work.** `.github/workflows/**` and `.github/actions/**` become Protected paths automatically once a repo has `requiredChecks` (`src/core/target-repos.ts:111`, `docs/adr/0019-autonomous-merges-need-an-independent-check.md:23`).

---

## 1. Deployment and AWS footprint

**Upstream decided**
- One CDK app deploys one stack, `SoftwareFactory`, in us-west-2. Only humans deploy it (`docs/design/01-architecture.md:33`, `infra/app.ts:9`).
- The factory has no inbound endpoint. Intake is a poll (`docs/design/01-architecture.md:29`).
- One deployment serves a comma-separated list of repos in `TargetRepo`, up to 1,024 characters (ADR-0018, `docs/adr/0018-one-deployment-serves-a-list-of-target-repos.md:7-13,31`).
- The registry `src/config/target-repos.ts` decides whether a repo is Autonomous, its models, its share and its Protected paths. No deploy parameter can make a repo Autonomous (`docs/design/01-architecture.md:122`, ADR-0018 `:17`).
- The Ledger table and both buckets are retained when the stack is deleted (`infra/factory-stack.ts:81,92,104`).

**Our pilot needs to configure or decide**
- Phase 2 (AIF-201): the first deploy with `-c agent=load-stub` and all required parameters. The exact values are in section 11.
- Phase 4 (AIF-402): PLAN adds the pilot repo to `TargetRepo`. With the load-test repo still listed, every repo then needs a registry entry with `concurrencyShare` below 1. Otherwise one repo's burst can take every slot (`docs/design/01-architecture.md:131`, ADR-0018 `:33`). Whether the load-test repo stays in the pilot stack is decision D8.
- AIF-107: `src/config/target-repos.ts` is empty today (`src/config/target-repos.ts:21-24`). A listed repo with no entry is not Autonomous and gets a share of 1 (ADR-0018 `:17`).

**Open risks**
- Region lock-in (Summary item 2).
- CDK context values are not stored anywhere: `cdk.json` has an empty `context` block. ADR-0018 notes that "a context value would also be lost on any deploy that forgot it" (`docs/adr/0018-one-deployment-serves-a-list-of-target-repos.md:25`). So a routine deploy that forgets `-c agent=load-stub` switches back to real agents, and one that forgets `-c maxConcurrentRuns` resets the cap to 10 (`infra/factory-stack.ts:131-136,164`). Parameters are different: CloudFormation keeps their last value (`README.md:52`).
- Deploy host. The stack builds `docker/lambda.Dockerfile` as an x86_64 image asset (`infra/factory-stack.ts:125,141`). Building it on our arm64 Mac would use emulation, the same limit AIF-104 hit. This is untested for the Lambda image.

## 2. Intake and the Ticket lifecycle

**Upstream decided**
- A poll runs every minute and reads from a cursor in the Ledger. It claims at most 200 new Triggers per poll, and an outage delays Tickets without losing them (ADR-0007, `docs/design/02-ticket-lifecycle.md:7`, `docs/design/07-reliability-and-operations.md:81`).
- Triggers come from 3 sources: a Ticket opened with no Task label (explore), the `agent:explore` or `agent:implement` label, and a comment on a factory PR (rework). A comment on a Ticket never starts a Run (`docs/design/02-ticket-lifecycle.md:9-14`).
- The prompt-injection boundary is GitHub write access. Only actors who can push to the repo can make the factory act (`docs/design/02-ticket-lifecycle.md:49`).
- Handoffs between Tasks are internal events, never label writes (ADR-0002).
- Escalation applies `ready-for-human` with one comment. The triggers are: explore says so, a Run cap of 10 or a lane cap of 15 is reached, 3 failures in a row, or a refused push or fast-forward. A Task label brings the Ticket back with fresh counts (`docs/design/02-ticket-lifecycle.md:146`).

**Our pilot needs to configure or decide**
- AIF-401: the pilot repo needs the labels `agent:explore`, `agent:implement`, `ready-for-human` and `factory:needs-human-merge` (`docs/design/02-ticket-lifecycle.md:12,145-146`), plus the triage labels in `docs/agents/triage-labels.md`.
- Ticket source: GitHub Issues only (ADR-0001). PLAN §5 question 4 is still open.
- Who has write access on the pilot repo, because that list is the set of people who can start Runs (decision D6).

**Open risks**
- A poison event stops the cursor for all repos until a human acts (`docs/adr/0007-polls-read-from-a-cursor-in-the-ledger.md:37`). The cursor is global, so one repo's backlog holds back the others (`:35,39`). The runbook (AIF-403) needs the "move `POLL/CURSOR`" procedure (`docs/design/07-reliability-and-operations.md:164`).
- Some backlogs cannot drain on their own: more than 1,000 items updated after the cursor, or about 700 issue events in one second (`docs/adr/0007-polls-read-from-a-cursor-in-the-ledger.md:34`). Deep `page=N` reads on `/issues/events` have never been tried on real GitHub (same line).

## 3. Run execution and the Runner

**Upstream decided**
- The Runner is Lambda MicroVMs, restored from a per-repo snapshot in about 3 s (ADR-0005). The image is x86_64 because Chrome for Testing has no linux-arm64 build (`docs/adr/0005-lambda-microvms-are-the-runner.md:21`).
- Time bounds: explore and review get 30 min and 60 turns, implement 90 min and 200 turns, rework 90 min and 150 turns. A Run's budget is 2 h, and the workflow times out at 3 h (`docs/design/03-run-execution.md:101-111`).
- Claude Code runs in bare mode. `CLAUDE.md` and `AGENTS.md` are read from `main`, never from the branch under work (`docs/design/03-run-execution.md:157`).
- A snapshot rebuilds when `main` moves (at most every 30 min), when it is 23 h old, or when the image definition changes. Snapshot builds use Lambda's default internet egress, not the firewall (`docs/design/03-run-execution.md:170,183`).
- A seed fetch reuses a bare repo kept in the core Lambda's 10 GB `/tmp` (ADR-0020).
- Default models: Sonnet for explore and review, Opus for implement and rework (`src/core/target-repos.ts:76-81`).

**Our pilot needs to configure or decide**
- AIF-401: the pilot repo needs `.factory/check.sh` on `main`. It runs in the snapshot's `/validate` hook (`runner/image/warm.sh:9`) and as Verify. If the repo is not a plain `npm ci` repo, it needs `.factory/setup.sh` too (`runner/image/Dockerfile:48`).
- AIF-202: record how long the snapshot build takes. The spike measured about 5 minutes (`docs/adr/0005-lambda-microvms-are-the-runner.md:5`).
- AIF-601: the seed fetch on a large repo. A cold Lambda instance still fetches full history, and a repo the size of rust-lang/rust does not fit (`docs/adr/0020-seed-fetches-reuse-a-kept-repo-per-lambda-instance.md:16`).
- Models per Task for the pilot repo (decision D3).

**Open risks**
- **Claude Code is not pinned.** `runner/image/Dockerfile:33` installs `@anthropic-ai/claude-code` with no version, and the snapshot rebuilds at least every 23 h. Agent behaviour can change between two pilot weeks without any change on our side. The weekly metrics (AIF-404) should record the Claude Code version in use.
- **Container images cannot be pulled during a Run.** A Check recipe that uses testcontainers needs a registry on the allow-list (`docs/adr/0005-lambda-microvms-are-the-runner.md:55`).
- Private repo contents stay in the core Lambda's `/tmp` while the instance lives, and in S3 under `runs/` for 30 days (`docs/adr/0020-seed-fetches-reuse-a-kept-repo-per-lambda-instance.md:17`, `docs/design/05-ledger-data-model.md:141`). This matters for decision D9.

## 4. Scheduling, the write budget and the merge lane

**Upstream decided**
- 10 slots globally by default. Each repo gets at most `ceil(concurrencyShare × cap)` (`docs/design/04-scheduling-and-merging.md:7`).
- A freed slot goes to the Run furthest along its Ticket (stage order, ADR-0009).
- GitHub writes go out 1 s apart, within a budget of 450 an hour per App. New Tickets are admitted only while the budget covers them (ADR-0011, `docs/design/04-scheduling-and-merging.md:99`). The upstream owner kept 450 on purpose, though load test a4 made 1,998 writes in its heaviest hour without pushback (`docs/adr/0011-github-writes-are-paced-and-budgeted-per-app.md:44`).
- Each repo has a merge lane. In it, the factory merges `main` into the PR, runs one Verify, and fast-forwards (ADR-0008, ADR-0010). Throughput is about 20 merges an hour per repo (`docs/design/04-scheduling-and-merging.md:179`).
- A failed Run is retried twice, then escalated (ADR-0012).

**Our pilot needs to configure or decide**
- Phase 4 (non-Autonomous) never uses the merge lane: the Ticket ends at "ready for review" and a human merges (`docs/design/02-ticket-lifecycle.md:145`). The lane matters only for the load-test repo (Phases 2–3) and for Phase 5.
- Phase 2: the 100-Ticket stub test (AIF-205) runs at the default cap and budget unless we pass `-c`. Upstream's a3 ran 100 Tickets at cap 10 (`docs/research/findings.md:190`). At the 450 budget, 100 Tickets take about 125 minutes instead of 37 (`docs/adr/0011-github-writes-are-paced-and-budgeted-per-app.md:43`). Expect the starved-queue alarm to fire during the test (`docs/design/07-reliability-and-operations.md:116`).
- The write budget, for decision D5.

**Open risks**
- The write budget is per App identity, so one App shared by the load-test repo and the pilot repo shares one budget (`docs/research/findings.md:211`).
- Raising `githubHourlyWriteBudget` for a load test and forgetting to lower it again carries GitHub's ban risk (PLAN §4; `docs/adr/0011-github-writes-are-paced-and-budgeted-per-app.md:44`).

## 5. Ledger and data model

**Upstream decided**
- One DynamoDB table with `pk`/`sk` and no GSIs. Every guarantee rests on conditional or transactional writes (`docs/design/05-ledger-data-model.md:3,117-133`).
- Point-in-time recovery is on, and the table is retained (`infra/factory-stack.ts:80-81`).
- S3 `runs/` objects expire after 30 days and `snapshots/` after 7 (`docs/design/05-ledger-data-model.md:141,148`). Log groups keep 1 month (`infra/operational-alarms.ts:21`).

**Our pilot needs to configure or decide**
- Nothing to configure. The retention values are code constants.
- PLAN §4 suggests destroying the dev stack between test phases. A destroy leaves the Ledger and both buckets behind (`infra/factory-stack.ts:81,92,104`), and it first needs a deploy that turns off the firewall's `DeleteProtection` (`docs/adr/0006-agent-egress-through-network-firewall.md:29`). The runbook (AIF-403) has to cover both.

**Open risks**
- A redeploy after a destroy meets a retained table and buckets with the same logical IDs. Whether CloudFormation then creates new ones or fails is untested here.

## 6. Security, egress and the merge gate

**Upstream decided**
- Everything inside a Runner is treated as attacker-controlled (`docs/design/06-security.md:3`).
- The GitHub App key lives in Secrets Manager. A resource policy denies `GetSecretValue` to everyone but the core role and `AdminRoleArn` (`docs/design/06-security.md:65`). Installation tokens are cached in Lambda memory for up to about 55 min (ADR-0013).
- There is one execution role per Task, each allowed to invoke only its own inference profiles. Verify's role has no Bedrock access (`docs/design/06-security.md:84`).
- Egress: DNS Firewall plus a routed Network Firewall with SNI and resolved-IP matching. Only npm is allowed. Bedrock and S3 go through VPC endpoints (ADR-0006, `docs/design/06-security.md:111-115`).
- The merge gate: Verify, review, the human-merge rule, optional independent checks, and a compare-and-swap fast-forward (`docs/design/06-security.md:121-131`).
- The App's permission sets per step are `issues`, `pull_requests`, `contents` and `checks`, read or write, plus `metadata: read`. The App never gets `workflows` (`src/adapters/github-app/github-app-adapter.ts:20-41`, `docs/adr/0019-autonomous-merges-need-an-independent-check.md:23`).

**Our pilot needs to configure or decide**
- AIF-006: create the App with exactly the permissions in `github-app-adapter.ts:20-41`, and install it on every listed repo. One repo the App cannot reach fails every poll (`docs/design/01-architecture.md:132`).
- AIF-007: `AdminRoleArn` must match `^arn:aws[a-z-]*:iam::\d{12}:role/.+$` (`infra/factory-stack.ts:72`).
- Accepting the residual risks for our account (decision D4).
- If the pilot repo needs more than npm (Python, Go, a container registry): a reviewed change to both `RUNNER_INTERNET_ALLOW_LIST` and `RUNNER_ALLOWED_DOMAINS` (`docs/adr/0006-agent-egress-through-network-firewall.md:39`). This is decision D2.
- If the pilot repo is not Node: its own `humanMerge.protectedPaths` and `testFiles` in the registry, because the defaults would not protect, for example, `pyproject.toml` (`src/core/target-repos.ts:51-53,87-105`).
- Phase 5 (AIF-501): `scripts/independent-check/independent-check.yml` still uses `actions/checkout@v4` and `actions/setup-node@v4` (`:39,45,59`). Rollout step 1 says to pin them to SHAs first (`docs/adr/0019-autonomous-merges-need-an-independent-check.md:50`). The rollout order is the workflow, then the registry entry, then branch protection (`docs/design/07-reliability-and-operations.md:161`). PLAN Phase 5 step 1 names all three in one step.

**Open risks**
- Verify's exit status can be forged by code under test until an independent check is required (`docs/design/06-security.md:141`). That is why PLAN keeps human merge until Phase 5.
- Branch protection cannot be enforced on a private repo owned by a free personal account (`docs/adr/0004-factory-merges-by-fast-forwarding-main.md:11`, `docs/adr/0019-autonomous-merges-need-an-independent-check.md:46`). Where the pilot repo lives and on which plan matters for Phase 5 (decision D7).
- Merging `main` into a PR after a workflow change on `main` may need the App's `workflows` permission. Upstream says to "check this during rollout" (`docs/adr/0019-autonomous-merges-need-an-independent-check.md:55`).
- Resolved-IP validation is not available in every Availability Zone. After the first deploy, check `DnsAzUnavailableFlows` (`docs/adr/0006-agent-egress-through-network-firewall.md:40`). This belongs in AIF-204.
- The NAT gateway is single, so an outage in its zone stops Runner egress (`docs/design/06-security.md:147`).

## 7. Reliability, alarms and operations

**Upstream decided**
- Every write is idempotent or conditional. Every Claimed Run can be found, and the poll and the sweep repair any half-done step (`docs/design/07-reliability-and-operations.md:3-7`, ADR-0014 to ADR-0017).
- There are 9 operational alarms on one SNS topic, plus one Bedrock spend alarm per inference profile (`docs/design/07-reliability-and-operations.md:101-114`).
- An escalated Ticket comes back by applying `agent:implement` or `agent:explore` (`docs/design/07-reliability-and-operations.md:162`). The factory stops when its scheduler is disabled (PLAN Phase 4 step 3).

**Our pilot needs to configure or decide**
- AIF-008 / AIF-206: the alarm destination. The stack offers the `AlarmEmail` parameter, which subscribes one address at deploy time. Leave it empty to subscribe out of band (`infra/operational-alarms.ts:143-152`).
- `BedrockSpendAlarmUsdPerHour`: the default is $20 an hour per profile (`infra/bedrock-spend-alarms.ts:42-47`). The pilot should pick a value that fits the AIF-003 budget (decision D3).
- AIF-403, the runbook: a stuck cursor (`docs/design/07-reliability-and-operations.md:164`), stranded Tickets (ADR-0017: the sweep only reports and never repairs, `docs/adr/0017-the-sweep-reports-stranded-tickets-from-idle-records.md:15`), escalations, and which alarms fire as expected during load tests (`docs/design/07-reliability-and-operations.md:116`).

**Open risks**
- Crash safety is tested by fault injection but has never been seen recovering live (`docs/research/findings.md:262`).
- No dashboard exists (`docs/research/findings.md:247`). AIF-404 needs its own queries.

## 8. The evidence and its limits

**Upstream decided** (CTO review, `docs/research/enterprise-cto-review.md:3,39`)
- A one-repo pilot with draft PRs under human approval. Autonomous merges and a fleet come later. Expand only if the pilot saves reviewer time or delivers faster without hurting quality, and only once a named owner can recover stalled work. PLAN Phases 4–5 follow this.

**What the evidence does not cover** (`docs/research/findings.md:256-263`)
- One test repo with small Tickets, at cap 10–20. Multi-repo behaviour has not been measured.
- Reviewer time and the human review queue were never measured. Upstream expects them to bind first (`:263`). This is why AIF-404 tracks reviewer minutes.
- Bedrock quotas were measured only on upstream's account: 30M TPM for Opus and 6M for Sonnet (`docs/research/findings.md:151`). AIF-002 must read ours.
- Cost: about $645 a month idle, $0.19 variable per merged Ticket, and $2.31 per merged Ticket fully loaded at 10 a day, all on upstream's bill (`docs/research/findings.md:29,180`).

## 9. Inconsistencies found in the upstream docs

| Where | What | Effect for us |
|---|---|---|
| `docs/design/01-architecture.md:113-120` | Lists 3 of the 7 CFN parameters | Use section 11, not the design doc |
| `docs/design/07-reliability-and-operations.md:159` | Names `TargetRepo` and `AdminRoleArn` for a deploy, and leaves out `GitHubAppId`, which is required (`infra/factory-stack.ts:74`, `README.md:46-49`) | Use the README command |
| `docs/design/07-reliability-and-operations.md:159` | Points at `docs/agents/working-agreements.md` for "this repo's standing exception" to "agents never deploy". That file does not exist in the fork (`docs/agents/` holds only `domain.md` and `triage-labels.md`) | Our fork rule applies: only a human deploys (`AGENTS.md`, fork rules box) |
| `docs/design/06-security.md:141`, `docs/adr/0019-autonomous-merges-need-an-independent-check.md:48` | Refer to upstream's test repo `rddefauw/cohort-005-project` | Our load-test repo comes from AIF-005 |

## 10. Owner decisions found (beyond AIF-001..008)

Each item needs the owner. None is on the roadmap yet.

| # | Decision | Why it is the owner's | Source | Blocks |
|---|---|---|---|---|
| D1 | If the region is not us-west-2: patch the fork (`infra/app.ts:9`, `infra/microvm-runner.ts:42`, the `us.` profile defaults) or stay in us-west-2 | Changes the security allow-list and puts us on a fork-only path | Summary item 2 | AIF-201 |
| D2 | Pilot repo toolchain. If it is not Node, allow more egress domains (a security trade-off) or pick a Node repo | Widens what an attacker-controlled Runner can reach | `docs/adr/0006-agent-egress-through-network-firewall.md:39`, `docs/design/06-security.md:114-115` | AIF-004, AIF-401 |
| D3 | Models per Task for the pilot repo, and the `BedrockSpendAlarmUsdPerHour` threshold (default $20/h per profile) | Spend | `src/core/target-repos.ts:76-81`, `infra/bedrock-spend-alarms.ts:42-47` | AIF-402 |
| D4 | Accept the residual risks in `06-security.md:137-148` for our account, or name which to close first | Upstream's acceptance was for their account | `docs/design/06-security.md:137-148` | AIF-301 (first real agent) |
| D5 | Keep the hourly write budget at 450, and set the rule for raising it in load tests | GitHub ban risk | `docs/adr/0011-github-writes-are-paced-and-budgeted-per-app.md:44` | AIF-205 |
| D6 | Who has write access on the pilot repo. That list is the set of people who can start Runs | Prompt-injection boundary | `docs/design/02-ticket-lifecycle.md:49` | AIF-401 |
| D7 | Where the pilot repo lives and on which GitHub plan. Branch protection needs an org or a paid plan for private repos | Phase 5 gate strength | `docs/adr/0004-factory-merges-by-fast-forwarding-main.md:11`, `docs/adr/0019-autonomous-merges-need-an-independent-check.md:46` | AIF-501 |
| D8 | One stack for the load-test and pilot repos (shared App, write budget and slots), or a separate stack or App for the pilot | Isolation of the real repo from load tests | `docs/design/01-architecture.md:131-132`, `docs/research/findings.md:211` | AIF-402 |
| D9 | Data handling. Pilot repo contents sit in S3 for 30 days, in logs for 1 month, and in core Lambda `/tmp`. The S3 access logs bucket is retained | Data classification of the pilot repo | `docs/design/05-ledger-data-model.md:141`, `infra/operational-alarms.ts:21`, `docs/adr/0020-seed-fetches-reuse-a-kept-repo-per-lambda-instance.md:17` | AIF-004 |
| D10 | Destroy between phases (leaves retained resources, and needs firewall protection off first) or keep the stack up and pay idle cost | Cost against teardown effort | `infra/factory-stack.ts:81,92,104`, `docs/adr/0006-agent-egress-through-network-firewall.md:29` | AIF-205, AIF-302 |

Not an owner decision, but open for an agent: pin the Claude Code version in `runner/image/Dockerfile:33`. Changing `runner/image` means running the Docker runner contract (`AGENTS.md`, fork rules).

## 11. What a first deploy needs

### CloudFormation parameters (`SoftwareFactory`)

| Parameter | Required | Default | Constraint | Source | Our value comes from |
|---|---|---|---|---|---|
| `TargetRepo` | yes | none | `owner/name`, comma-separated, no spaces, ≤ 1,024 chars | `infra/factory-stack.ts:62-68` | AIF-005 (Phase 2), plus AIF-004 (Phase 4) |
| `AdminRoleArn` | yes | none | `^arn:aws[a-z-]*:iam::\d{12}:role/.+$` | `infra/factory-stack.ts:69-73` | AIF-007 |
| `GitHubAppId` | yes | none | digits only | `infra/factory-stack.ts:74` | AIF-006 |
| `AlarmEmail` | no | `""` (no subscription) | empty or `x@y` | `infra/operational-alarms.ts:143-152` | AIF-008 |
| `BedrockSpendAlarmUsdPerHour` | no | `20` | Number ≥ 0 | `infra/bedrock-spend-alarms.ts:42-47` | D3 |
| `OpusInferenceProfileSource` | no | `us.anthropic.claude-opus-5-5` | `^[a-z0-9.:-]+$` | `infra/inference-profiles.ts:20,48-53` | AIF-001/AIF-002 (must exist in the region) |
| `SonnetInferenceProfileSource` | no | `us.anthropic.claude-sonnet-5-5` | `^[a-z0-9.:-]+$` | `infra/inference-profiles.ts:21,48-53` | AIF-001/AIF-002 |

CloudFormation keeps each parameter's last value, so later deploys need not name them again (`README.md:52`).

### CDK context values (`-c`, not kept between deploys)

| Context | Default | Allowed | Source | Phase 2 | Phase 3 on |
|---|---|---|---|---|---|
| `agent` | `claude-code` (unset) | `stub`, `load-stub`, `claude-code` | `infra/factory-stack.ts:164-165` | `load-stub` | unset (AIF-207) |
| `maxConcurrentRuns` | 10 (unset) | integer 1–100 | `infra/factory-stack.ts:134-136` | unset, or raised only for AIF-205 | unset |
| `githubHourlyWriteBudget` | 450 | integer 1–5,000 | `infra/factory-stack.ts:131-132`, `src/core/write-budget.ts:22` | unset (D5) | unset |

`cdk.json` sets no context (`cdk.json`), so each deploy carries exactly the `-c` values typed on its command line.

### Fixed by code (not a parameter)

| Item | Value | Source |
|---|---|---|
| Region | us-west-2 | `infra/app.ts:9` |
| App key secret name | `software-factory/github-app-private-key`, created by a human, imported by name | `infra/factory-stack.ts:30,122`, `README.md:40` |
| Internet allow-list | `registry.npmjs.org` | `infra/runner-egress-firewall.ts:25` |
| DNS allow-list | npm, `bedrock-runtime.us-west-2.amazonaws.com`, the artifact bucket | `infra/microvm-runner.ts:42,168` |
| Registry | empty: no repo is Autonomous | `src/config/target-repos.ts:21-24` |

### Prerequisites outside the stack
- The App PEM is stored as-is in that secret, in the deploy region (`README.md:40`). The App is installed on every repo in `TargetRepo` (`docs/adr/0018-one-deployment-serves-a-list-of-target-repos.md:19`).
- The target repo has a passing `.factory/check.sh` on `main` (`docs/design/07-reliability-and-operations.md:161`).
- The account is bootstrapped for CDK. The stack reads the default synthesizer's CloudFormation execution role (`infra/factory-stack.ts:174`), and the Lambda image is built as a Docker asset (`infra/factory-stack.ts:125`).

### First-deploy command (Phase 2, AIF-201)

Adapted from `README.md:46-49` and `docs/design/07-reliability-and-operations.md:163`. A human runs it. The angle brackets are values from AIF-001..008.

```bash
npx cdk deploy SoftwareFactory --profile <owner profile> -c agent=load-stub \
  --parameters TargetRepo=<load-test owner/name> \
  --parameters AdminRoleArn=arn:aws:iam::<account>:role/<admin role> \
  --parameters GitHubAppId=<App ID> \
  --parameters AlarmEmail=<on-call address or empty>
```

After the deploy, upstream's design says to check:
- `DnsAzUnavailableFlows` in both zones (`docs/adr/0006-agent-egress-through-network-firewall.md:40`);
- the first snapshot build (AIF-202);
- the Runner contract on MicroVMs with `SF_RUNNER_CONTRACT_FIREWALL_LOGS` and `SF_RUNNER_CONTRACT_MODEL_ARNS` set (`README.md:112`, AIF-204).
