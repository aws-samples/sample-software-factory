# Sample Software Factory

A sample AI coding software factory on AWS. It polls GitHub for Tickets, runs coding agents (Claude Code on Amazon Bedrock) in Lambda MicroVMs, verifies their work, and merges it through its own merge lane. It follows the pattern of the [AI Hero software factory course](https://github.com/ai-hero-dev/cohort-005-project), and explores which AWS services help a factory past its scaling limits.

See `docs/design/` for the design with diagrams, and `AGENTS.md`, `GLOSSARY.md` and `docs/adr/`. `docs/research/` holds the load tests and other experiments behind the design.

## Findings

[`docs/research/findings.md`](docs/research/findings.md) answers, per factory component, what breaks at scale and which AWS services help, from live load tests (up to 300 Tickets) and simulation. In short:

- **Merging breaks first.** With fast-forward-only merges, 3 of 24 real-agent Tickets merged in a burst. A per-repo merge lane raised that to 24 of 24, including four Tickets that edit the same file.
- **The merge lane is also the biggest cost lever.** A merged Ticket cost $2.73 before it and about $0.19 after ([`cost-per-change.md`](docs/research/cost-per-change.md)). An idle deployment costs about $645 a month, most of it the Network Firewall endpoints.
- **Polling with a fixed lookback silently lost Tickets.** A poll cursor and a stalled-intake alarm fixed it.
- **What stranded Tickets was transient faults between steps, not capacity.** Making every step safe to repeat brought a 100-Ticket run to 0 failures.
- **Lambda MicroVMs and Bedrock were never the constraint:** about 3-second starts, and no throttling.

```bash
npm install
npm run ci          # typecheck, core import boundary, tests, cdk synth
npm test            # core tests through fake ports, adapter and contract tests, CDK synth test
npm run check:core  # src/core may import only from src/core (no AWS SDK)
npm run synth       # cdk synth (agents never deploy; humans do)
```

- `src/core/`: the factory core, pure domain logic behind the GitHub, Runner, Ledger and Clock ports (`ports.ts`).
- `src/config/target-repos.ts`: the Target repo registry (Autonomous flag, model per Task, concurrency share). The only place a repo becomes Autonomous; never read from a target repo.
- `src/fakes/`: in-memory fakes of each port.
- `src/adapters/`: the real adapters. The GitHub App adapter (`github-app/`) uses installation tokens scoped to one Target repo and each call's permissions, reusing one per permission set in each Lambda instance until shortly before it expires (#26). The DynamoDB Ledger. The WorkflowRunner (the Runner port on AWS), the `RunnerBackend` the Run workflow drives, the stub Runner, and the Lambda MicroVM Runner (`microvm/`: the adapter, the snapshot builder, Task prompts).
- `runner/image/`: the per-repo Runner snapshot (ADR-0005): its `Dockerfile`, agentd (the in-VM exec server the factory drives from outside), and the scripts that seed the checkout and hand back the bundle.
- `src/lambda/`: Lambda entry points. The core Lambda is the only reader of the GitHub App key, and builds the Runner snapshots. The runner Lambda drives each Run's MicroVM.
- `infra/`: the CDK app (`SoftwareFactory` stack, us-west-2). `infra/microvm-runner.ts` is the Runner's egress VPC, DNS Firewall, execution roles and runner Lambda; `infra/runner-egress-firewall.ts` its Network Firewall and Bedrock endpoint (ADR-0006); `infra/inference-profiles.ts` the inference profile per agent Task and model; `infra/bedrock-spend-alarms.ts` a spend alarm per profile; `infra/operational-alarms.ts` the alarm topic and alarms (#14). `docker/lambda.Dockerfile` builds the Lambdas' image (they need git).

## Deploy

A human deploys. The stack's parameters are in `docs/design/01-architecture.md`.

Before the first deploy:

1. Create a GitHub App for the factory and install it on each Target repo.
2. Store the App's private key (the PEM as-is) in AWS Secrets Manager as `software-factory/github-app-private-key` in us-west-2. The stack imports this secret and never creates it.
3. Add each Target repo to `src/config/target-repos.ts` if the factory should merge its PRs itself (Autonomous). A repo with no entry gets PRs for a human to merge.

The first deploy names every required parameter:

```bash
npx cdk deploy SoftwareFactory --profile <your profile> \
  --parameters TargetRepo=owner/repo \
  --parameters AdminRoleArn=arn:aws:iam::<account>:role/<admin role> \
  --parameters GitHubAppId=<your App ID>
```

CloudFormation keeps each parameter's last value, so a routine deploy names none:

```bash
npx cdk deploy SoftwareFactory --profile <your profile>
```

**Several Target repos** (#40, ADR-0018): set `TargetRepo` to the repos joined by commas, with no spaces, once. Later deploys keep the list.

```bash
npx cdk deploy SoftwareFactory --profile <your profile> --parameters TargetRepo=owner/repo-a,owner/repo-b
```

Before that, install the factory's GitHub App on every repo in the list: a repo it can't reach fails every poll. Give each repo an entry in `src/config/target-repos.ts` with a `concurrencyShare` below 1, so one repo's burst can't take every slot. A repo with no entry isn't Autonomous. Each repo gets its own snapshot; the snapshot schedule starts a new repo's build within 10 minutes of the deploy. To drop a repo, wait until it has no Runs in flight, then deploy the shorter list, such as `--parameters TargetRepo=owner/repo-a`. The factory refuses GitHub calls for a repo no longer listed, so a Run still going there fails.

## The Runner

Each Run gets a fresh Lambda MicroVM started from its Target repo's snapshot, which the core rebuilds when `main` moves (at most every 30 minutes) and at least daily. The Run workflow drives it from outside through agentd: seed the checkout from a bundle the factory fetched (a delta against the snapshot's commit), run the agent or the Check recipe, then hand back a bundle through a presigned PUT for one key. Verify's result is the Check recipe's exit status as the factory observed it. The Runner holds no GitHub credential. Its egress goes through the factory's Network Connector, a DNS Firewall allow-list (npm, Bedrock, the factory's bucket) and Network Firewall, which passes only the npm registry and blocks direct-IP connections. Bedrock is reached through a VPC interface endpoint (ADR-0006).

Agent Tasks run Claude Code on Bedrock (`runner/image/agent.sh`, `AGENT_MODE=claude-code`):

- **Model and role.** Each Task runs on the model the registry gives it (`src/config/target-repos.ts`), through that Task's own application inference profile for that model. Its execution role may invoke only those profiles.
- **Bounds.** Each Run is bounded by its Task's turn limit and timeout (`AGENT_RUN_LIMITS` in `src/adapters/microvm/limits.ts`), inside the 2-hour Run budget.
- **Prompts and guidance.** Task prompts are in `src/adapters/microvm/prompts.ts`, and carry the Ticket and any collaborator comments the core read outside the Runner. The repo's `CLAUDE.md` and `AGENTS.md` are read from the base branch as seeded, never from the branch under work, and Claude Code loads nothing from the checkout.
- **Spend alarms.** Each profile has an hourly Bedrock spend alarm (`BedrockSpendAlarmUsdPerHour`) on the alarm topic.

Passing `agent: "stub"` to `MicrovmRunnerInfra` (in `infra/factory-stack.ts`) brings back the stub agent's fixed commit.

## Contract suites against real adapters (opt-in)

Each port's shared contract (`test/contracts/*.contract.ts`) runs against the fake on every `npm test`. The real-adapter runs are skipped unless you set their variables.

**Ledger on DynamoDB Local** (no AWS account involved):

```bash
docker run -d --rm --name ddb -p 127.0.0.1:8000:8000 amazon/dynamodb-local
SF_LEDGER_CONTRACT_TABLE=ledger-contract SF_LEDGER_CONTRACT_ENDPOINT=http://127.0.0.1:8000 npx vitest run test/contracts
```

**Ledger on a dev table in AWS**: set `SF_LEDGER_CONTRACT_TABLE` to a dev table with string keys `pk`/`sk` (never the deployed factory's table), plus `AWS_PROFILE`, and optionally `SF_LEDGER_CONTRACT_REGION` (default us-west-2). Each test writes under its own key prefix, and the items are left behind.

**GitHub on a test repo**: this spends GitHub write budget (four scratch branches, a draft PR, a comment, labels, reviews, a check run and a merge between scratch branches), so run it sparingly. It fast-forwards and merges only its own scratch branches, never `main`. The suite closes its PR and deletes its branches afterwards.

```bash
SF_GITHUB_CONTRACT_REPO=owner/test-repo \
SF_GITHUB_CONTRACT_APP_ID=<your App ID> \
SF_GITHUB_CONTRACT_PRIVATE_KEY_FILE=/path/to/local/app-key.pem \
SF_GITHUB_CONTRACT_TICKET=1 \
SF_GITHUB_CONTRACT_COLLABORATOR=your-login \
SF_GITHUB_CONTRACT_APP_LOGIN='your-app-slug[bot]' \
npx vitest run test/contracts/github-app.test.ts
```

Optional: `SF_GITHUB_CONTRACT_OUTSIDER` (a login without write access, default `octocat`) and `SF_GITHUB_CONTRACT_MAIN_FILE` (a file on `main`, default `README.md`).

**Runner image in Docker** (no AWS account involved): builds `runner/image` as the snapshot builder does, with a stand-in repo, and runs the shared Runner contract with one container per MicroVM. It checks what the local agentd skips: `runuser` and the factory user, the jobs' PATH, dockerd and Postgres from `start.sh` with an empty `/run`, and the lifecycle hooks in Lambda's documented shapes. Run it after any change under `runner/image`, before deploying. It needs Docker. The first build takes several minutes, and later builds are cached.

```bash
SF_RUNNER_DOCKER=1 npx vitest run test/contracts/microvm-runner-docker.test.ts
```

**Runner on real Lambda MicroVMs**: needs the deployed stack and a built Runner snapshot, and costs a few cents per run. It runs the shared Runner contract plus Postgres, Docker and egress checks inside the MicroVM. The egress checks show that Network Firewall blocks a direct-IP connection, an allowed name sent to another IP, and DNS through an outside resolver (ADR-0006). With `SF_RUNNER_CONTRACT_FIREWALL_LOGS` set, the suite also waits, up to 10 minutes, for both blocked connections to show up in the firewall's alert log. With `SF_RUNNER_CONTRACT_MODEL_ARNS` set, it shows that the implement role can invoke its own inference profile through the interface endpoint, but not another Task's, and that Verify's role can't invoke Bedrock at all. That spends one output token.

```bash
AWS_PROFILE=<your profile> \
SF_RUNNER_CONTRACT_BUCKET=<the stack's RunArtifacts bucket> \
SF_RUNNER_CONTRACT_IMAGE_ARN=arn:aws:lambda:us-west-2:<account>:microvm-image:sf-runner-<repo> \
SF_RUNNER_CONTRACT_IMAGE_VERSION=<an active version> \
SF_RUNNER_CONTRACT_ROLES='{"verify":"arn:...","implement":"arn:...","rework":"arn:...","review":"arn:...","explore":"arn:..."}' \
SF_RUNNER_CONTRACT_EGRESS_ARN=<the stack's egress Network Connector ARN> \
SF_RUNNER_CONTRACT_MODEL_ARNS='<the runner Lambda's MODEL_ARNS>' \
SF_RUNNER_CONTRACT_FIREWALL_LOGS=<the Runner egress firewall's alert log group> \
npx vitest run test/contracts/microvm-runner.test.ts
```

The same contract runs on every `npm test` against the stub and against the MicroVM adapter with a local agentd (`test/contracts/microvm-runner-local.test.ts`).

## Load tests (#19)

`scripts/load/` files a burst of Tickets in a load-test Target repo, reports what the factory did with them, and cleans up. Use a dedicated repo (a fork of the [reference repo](https://github.com/ai-hero-dev/cohort-005-project), with the factory's GitHub App installed and a passing `.factory/check.sh` on `main`), registered Autonomous in `src/config/target-repos.ts`. Tickets are filed as you (through `gh`), since the factory only accepts Tickets from collaborators.

1. **Phase A, the infrastructure:** deploy with the load-test stub agent (`npx cdk deploy SoftwareFactory -c agent=load-stub`), wait for the Runner snapshot to rebuild, then file Tickets. Each asks for one new file, which the stub's fixed commit stands in for; the stub also passes every review, so Tickets reach the merge with no Bedrock spend. Redeploy without `-c agent` afterwards: the stub's reviews judge nothing.

   ```bash
   npx tsx scripts/load/driver.ts --repo owner/load-test --run-id a1 --count 100 --yes
   ```

2. **Phase B, real agents:** deploy with the default agent, check the Bedrock TPM quotas for both profiles, then file the example Tickets (20 helpers in their own files, and 4 that all edit `app/lib/utils.ts`, to produce conflicts).

   ```bash
   npx tsx scripts/load/driver.ts --repo owner/load-test --run-id b1 --templates scripts/load/phase-b.example.json --yes
   ```

3. **Report**, once the factory has finished with the Tickets. It reads the Tickets from GitHub, the core Lambda's `run-outcome` and `github-call` log entries (through Logs Insights), and CloudWatch sums for Bedrock throttles and tokens and Run workflow failures. It writes `docs/research/load-test-<run-id>.md`.

   ```bash
   npx tsx scripts/load/report.ts --repo owner/load-test --run-id a1 --profile <your profile> --region us-west-2 --cap 10 --description "phase A: stub agent, cap 10"
   ```

4. **Teardown**, after the report (it deletes the label the report finds the Tickets by). It closes the run's Tickets and open PRs and deletes their `agent/<n>` branches, without commenting. Merged work stays on `main`.

   ```bash
   npx tsx scripts/load/teardown.ts --repo owner/load-test --run-id a1 --yes
   ```

To load-test above the defaults, add `-c maxConcurrentRuns=N` (the global Run cap, 10 by default) and `-c githubHourlyWriteBudget=N` (450 by default) to the deploy, and redeploy without them afterwards.

The driver and teardown only print their plan without `--yes`. The driver files one Ticket every 3 seconds by default (`--interval-sec`), well under GitHub's content-creation limit.

**Several repos in one run** (#40): deploy with the repos in `TargetRepo` (see Deploy), then give each script the same list in `--repo`, joined by commas. The driver deals Tickets round robin, so 100 Tickets over 4 repos puts 25 in each. Its interval is for the whole run, not per repo, since GitHub's content-creation limit counts your writes across repos. The report adds a **Per repo** table (Tickets, merges, stranded, Runs, filed to merged, merges an hour, peak slots, GitHub requests and writes) beside the totals, and names Tickets as `owner/name#n`. Teardown cleans up each repo in turn.

```bash
npx tsx scripts/load/driver.ts --repo owner/load-1,owner/load-2 --run-id m1 --count 100 --yes
npx tsx scripts/load/report.ts --repo owner/load-1,owner/load-2 --run-id m1 --profile <your profile> --region us-west-2 --cap 20
npx tsx scripts/load/teardown.ts --repo owner/load-1,owner/load-2 --run-id m1 --yes
```

Each repo needs what a single load-test repo needs: a fork of the reference repo, the App installed, a passing `.factory/check.sh` on `main`, and an Autonomous registry entry, here with a `concurrencyShare` such as 0.5. With `--templates`, the templates are dealt the same way, so each repo gets different Tickets.

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the LICENSE file.
