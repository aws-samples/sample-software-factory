# AI-Factory: Implementation Plan

Status: draft, 2026-12-19. Nothing is built or deployed yet.

Sources (read 2026-12-19):
- Article: https://builder.aws.com/content/3NFg8wPXGDFFmlJq1MNmD9GPHRk/building-a-sofware-factory-on-aws (Randy D, AWS, 2026-12-09)
- Reference code: https://github.com/aws-samples/sample-software-factory (TypeScript, CDK, MIT-0). Read: README, AGENTS.md, ADR-0018, ADR-0019, `docs/research/enterprise-cto-review.md`, `docs/design/01-architecture.md` (parameters section).

## 1. Strategy

**Start from the AWS sample. Do not rebuild it from scratch.** The sample already contains the parts the article says are hard:
- the per-repo merge lane (ADR-0008/0010)
- the poll cursor and the stalled-intake alarm (ADR-0007)
- idempotent steps and the sweep (ADR-0014..0017)
- GitHub write pacing (ADR-0011)
- the independent check before an autonomous merge (ADR-0019)

It has about 560 tests, a pure `src/core` behind ports, fakes, and contract suites. Rebuilding that would mean relearning the four failures the article describes.

**Roll out the way the sample's CTO review recommends:** a pilot on one low-sensitivity repo that opens **draft PRs for a human to merge**. Autonomous merge comes later, behind a gate (Phase 6).

Caveat: the sample is "a sample, not a product". We own the fork, its upgrades, and its security once we adopt it.

## 2. Target architecture (unchanged from the sample)

```
GitHub Issues (ready-for-agent) ──poll──> EventBridge Scheduler -> core Lambda
                                                   │  (GitHub App, short-lived tokens; agents hold none)
                                                   v
                                     DynamoDB ledger (claims, slots, queues, poll cursor)
                                                   │
                                                   v
                                  Step Functions: one execution per Run
                                                   │
                                                   v
                     runner Lambda -> Lambda MicroVM from per-repo snapshot (~3 s)
                         Claude Code on Bedrock (inference profile per Task)
                         egress: DNS Firewall + Network Firewall, Bedrock via VPC endpoint
                                                   │
         Ticket: claim -> implement -> verify -> review -> (rework) -> merge lane -> main
                                                   │
                         CloudWatch Logs Insights + alarms -> SNS
```

## 3. Phases

Each phase has an exit criterion. Do not start the next phase until it holds.

### Phase 0: Decisions and prerequisites (owner: human, ~1 day)

| # | Item | Notes |
|---|---|---|
| 0.1 | AWS account and region | The sample deploys to **us-west-2**. Confirm that Lambda MicroVMs and the chosen Claude models on Bedrock are available in the account and region (unverified for this account). |
| 0.2 | Bedrock model access and quotas | Check the TPM quotas for the models in `src/config/target-repos.ts`. |
| 0.3 | Budget approval | Idle cost is about **$645/month**, 97% of it from the two Network Firewall endpoints (sample's measured bill). Variable cost was about $0.19 per merged ticket with the merge lane. Set up AWS Budgets and alerts before the first deploy. |
| 0.4 | Pilot repo | Pick a low-sensitivity internal repo with a real backlog. It must have a **deterministic check** (lint + typecheck + tests) that can run as `.factory/check.sh`. |
| 0.5 | Load-test repo | A fork of `ai-hero-dev/cohort-005-project`, used only for Phases 2–3. |
| 0.6 | GitHub App | Create the factory's GitHub App and install it on both repos. Store the PEM in Secrets Manager as `software-factory/github-app-private-key` in the deploy region. The stack imports this secret; it never creates it. |
| 0.7 | Admin role | Create the IAM role for `AdminRoleArn`, the only human role that can read the App key. |
| 0.8 | Alert destination | Decide where the SNS alarm topic goes (email or chat). |

Exit: every row is decided and the prerequisites exist.

### Phase 1: Adopt the baseline locally (no AWS spend, ~1–2 days)

1. Fork `aws-samples/sample-software-factory` into our org and clone it into `AI-Factory/`. Keep `upstream` as a remote so we can pull fixes.
2. `npm ci && npm run ci` (typecheck, core import boundary, tests, `cdk synth`). Record the pass count.
3. Run the opt-in contract suites that need no AWS:
   - Ledger on DynamoDB Local
   - Runner image in Docker (`SF_RUNNER_DOCKER=1`)
4. Read `docs/design/01..07` and all ADRs. Write our own `AGENTS.md` with our deltas: language, branch flow, who deploys.
5. Fill in `src/config/target-repos.ts`: the load-test repo as Autonomous, and the pilot repo **not** Autonomous.

Exit: `npm run ci` is green on our fork, both local contract suites pass, and the registry is reviewed.

**Status 2026-12-19:**
- Fork: `devops-king-max/sample-software-factory`. Local clone: `AI-Factory/software-factory`, tip `5fad370`, with `upstream` set to aws-samples.
- `npm run ci`: green. 705 tests passed, 6 skipped, `cdk synth` ok.
- Ledger contract on DynamoDB Local: 78/78 passed.
- Runner image in Docker: 10/11 passed. The one failure is the Docker-in-Docker check (#15). It is a host limitation, not a code defect: the runner image is linux/amd64, it runs under Rosetta on this arm64 Mac, and the nested `docker run` fails with "rosetta error: failed to open elf". This check gets covered on real x86_64 MicroVMs in Phase 2, or it can be re-run on an x86_64 Linux host.
- Still open in this phase: our own `AGENTS.md`, and the review of `src/config/target-repos.ts`.

### Phase 2: Infrastructure validation with the stub agent (Phase A in the sample; small spend)

1. Deploy with `-c agent=load-stub` to the load-test repo: `npx cdk deploy SoftwareFactory --parameters TargetRepo=… AdminRoleArn=… GitHubAppId=…`. A human runs the deploy.
2. Wait for the runner snapshot to build.
3. Run the GitHub contract suite against the load-test repo, once.
4. Run the Runner contract suite on real MicroVMs. It also proves the firewall blocks direct-IP egress and that each Task's role can invoke only its own inference profile.
5. Run the load driver: `--count 20`, then `--count 100`. Then `report.ts`, then `teardown.ts`.
6. Trigger an alarm on purpose (for example, pause the scheduler) and confirm the SNS message arrives.

Exit: 100/100 stub tickets merged, contract suites green, alarm delivery confirmed. Redeploy **without** `-c agent` afterwards, because the stub passes every review.

### Phase 3: Real agents on the load-test repo (Phase B in the sample; ~tens of USD)

1. Deploy with the default agent. Check the Bedrock TPM quotas.
2. File `scripts/load/phase-b.example.json`: 24 tickets, 4 of them editing the same file.
3. Report, and compare with the sample's results (b3: 23–24 of 24 merged, about $0.19 per merged ticket).
4. Check that the per-profile Bedrock spend alarms appear in CloudWatch.

Exit: at least 22 of 24 merged, cost per merged ticket in the same range as the sample, and no stranded ticket left unexplained.

### Phase 4: Pilot on a real repo, human merge (2–4 weeks)

1. Prepare the pilot repo:
   - `.factory/check.sh`
   - `CLAUDE.md`/`AGENTS.md` on `main` (the runner reads them from the base branch only)
   - triage labels (`ready-for-agent`, `ready-for-human`, …)
   - branch protection with CI required
2. Add the pilot repo to `TargetRepo`, **not Autonomous**. The factory opens PRs and humans merge them.
3. Write the runbook (owner: a named person):
   - escalated tickets (`ready-for-human`, `factory:needs-human-merge`)
   - stalled intake and replay
   - spend alarms
   - how to stop the factory (disable the scheduler)
4. Measure, per ticket, against comparable tickets done the usual way:
   - time from ticket to accepted PR
   - **reviewer minutes** (the article says it did not measure this)
   - acceptance rate and escalation rate
   - follow-up defects
   - fully loaded cost per accepted change: Bedrock, MicroVM, networking, logs, and reviewer time

Exit, and go/no-go for Phase 5: the pilot saves reviewer time or shortens delivery **without** degrading quality, and the on-call owner has recovered at least one stalled or escalated ticket using the runbook.

### Phase 5: Autonomous merge on the pilot repo (gated)

Enable only if Phase 4 passed.
1. Add `requiredChecks: [{ name: "independent-check", app: "github-actions" }]` to the registry entry (ADR-0019). Use `scripts/independent-check/` for the workflow and `protect-main.sh` for branch protection.
2. Make sure `.github/workflows/**` is treated as Protected paths (human merge).
3. Set `autonomous: true` and `concurrencyShare` below 1.
4. For the first week, review every autonomous merge after it lands, and track post-merge defects.

Exit: one week with no post-merge defect caused by the factory, and no merge without a passing independent check.

### Phase 6: Scale out (later; only with evidence)

- **More repos (ADR-0018).** Use a comma-separated `TargetRepo` and a `concurrencyShare` for each repo.
- **Known ceilings:**
  - GitHub writes: 450/hour per App, about 45 tickets/hour. Adding repos does not raise this.
  - Polling: about 180 requests/hour per busy repo, about 23 busy repos per App installation.
  - The fix for polling is webhook intake, which is parked in the sample as #28.
- **Benchmark before sizing:** the seed fetch on a large repo, because the core Lambda fetches `main` plus the branch per Run.
- **Cost:** fixed cost dominates below about 110 tickets/day. To lower it, look at one shared egress VPC, or a cheaper egress control for non-production. A cheaper egress control is a security trade-off and needs its own ADR.

## 4. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Verify's exit status comes from inside the VM that runs the PR's code, so the code could forge it | An autonomous merge of bad code | Human merge until Phase 5. Then an independent check from a different App, plus branch protection (ADR-0019). |
| $645/month fixed cost | Poor ROI at low volume | Budget alarms. Destroy the dev stack between test phases. Fixed cost dominates below about 110 tickets/day. |
| Lambda MicroVM or model availability in our region or account | Blocks deploy | Verify in Phase 0.1 before any work. |
| Sample code drift and maintenance | We own a fork of a sample | Keep `upstream`, pull deliberately, keep `npm run ci` green. |
| GitHub write limit and possible App ban | Factory stalls or gets banned | Keep the 450/hour budget. Raise it only for load tests, then redeploy without it. |
| Reviewer load is the real cost | Throughput gains do not show up | Measure reviewer minutes in Phase 4. They are a go/no-go criterion. |
| Intake ties (more than 200 events with the same timestamp) | Silent stall (fixed upstream in #37) | Confirm the fix is in our fork. Alarm on the age of unclaimed work. |

## 5. Open questions for the owner

1. Which AWS account and region? Is us-west-2 acceptable?
2. Which repo is the pilot?
3. Is about $645/month idle plus usage approved for the pilot period?
4. Ticket source: is GitHub Issues acceptable? The sample targets GitHub only (ADR-0001). Jira or Linear intake would be new work.
5. Who is the on-call owner for escalations and stalled intake?
