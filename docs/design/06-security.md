# 06 Security

The threat model starts from one assumption: **everything inside a Runner is attacker-controlled.** That covers the agent, which reads Ticket text and repo content and can be prompt-injected, and, during Verify, the code under test. The design keeps everything that matters outside the Runner. Credentials, GitHub writes, the result of a Run and the decision to merge all live in the core. Origins: the #3 security review, ADR-0003, ADR-0005 and ADR-0006.

## Trust boundaries

```mermaid
flowchart TB
    subgraph untrusted ["Untrusted: inside the MicroVM"]
        agent["Claude Code / code under test<br/>(unprivileged factory user, docker group)"]
        agentd["agentd (root)<br/>job token in memory"]
        imds["IMDSv2: execution role credentials<br/>(treated as agent-readable)"]
    end

    subgraph semi ["Factory, no GitHub key"]
        runnerFn["Runner Lambda<br/>RunMicrovm, auth tokens,<br/>presigned URLs, runs/* in S3"]
        wf["Run workflow<br/>carries only runId"]
    end

    subgraph trusted ["Factory, trusted"]
        core["Core Lambda<br/>GitHub App key reader,<br/>every GitHub write,<br/>every decision"]
        ledger[(Ledger)]
        secret[(App key)]
    end

    gh[(GitHub)]
    humans([Collaborators with write access])

    humans -- "Tickets, labels, comments" --> gh
    gh -- "poll: actor write access checked" --> core
    core --> secret
    core <--> ledger
    core -- "scoped installation tokens" --> gh
    core -- "start.json, seed" --> runnerFn
    wf --> runnerFn
    runnerFn -- "JWE + job token" --> agentd
    agentd --> agent
    agent -. "only: presigned GET seed,<br/>presigned PUT bundle (one key, 10 min)" .-> runnerFn
    runnerFn -- "exit status, bundle, report<br/>validated outside" --> core
```

What crosses each boundary, and how it is checked:

| Crossing | What | Check |
|---|---|---|
| GitHub → core | Activity events | Only actors with push access can create Triggers, checked against GitHub's current permissions. Ticket comments never start a Run. |
| Core → Runner | Ticket text, Triggers, Check recipe, seed bundle | The seed comes from a read-only token, outside the Runner. The Runner sets refs from SHAs the factory recorded, never from the bundle. |
| Runner → core | Verify's exit status | Read by the runner Lambda from agentd, which runs inside the VM. The agent and the Check recipe can't write it directly, but code that takes over the VM could forge it (see the accepted risks below). On a repo with required independent checks, a merge also needs a check run from a named App outside the Runner (ADR-0019). |
| GitHub → core | Independent check runs | Counted only from the App the registry names (GitHub sets a check run's App from the token that posted it), only on the exact commit to merge, and only with conclusion `success` (ADR-0019). |
| Runner → core | Commits | The head is read from the bundle the factory received, which must hold exactly one ref built on `BASE_SHA` |
| Runner → core | Review and explore reports | Parsed and validated as JSON. A report decides only the Handoff, never a merge by itself. |
| Core → GitHub | Every write | Fast-forward only. There is no force-push in the port. The merge is a compare-and-swap. |

## Credentials

| Credential | Where it exists | Scope | Never in |
|---|---|---|---|
| GitHub App private key | Secrets Manager, and core Lambda memory | Mint installation tokens | The environment, logs, S3, the Runner |
| Installation tokens | Core Lambda memory, cached per repo and permission set, about 55 min (ADR-0013) | One repo, the fixed permission set one port step needs | Durable storage, logs, the Runner |
| Execution role credentials | The MicroVM, via IMDS | See IAM below | Anything outside the boundary |
| Job token | agentd memory, `runner.json`, `runHookPayload` | One VM's agentd | Logs |
| MicroVM auth token (JWE) | Runner Lambda, per check | One VM's agentd port, 5 min | The Runner |
| Presigned URLs | The job's environment | One S3 key, one verb, 10 min | Runner logs, where their queries are redacted |

The App key's secret has a resource policy that **denies** `GetSecretValue` to every principal except the core role and the admin role. It also denies every other action to everyone but the admin and CloudFormation's execution role. The secret is created by a human outside the stack and only imported by name.

## IAM

```mermaid
flowchart LR
    subgraph boundary ["RunnerBoundary permissions boundary"]
        direction TB
        allow["Allow at most:<br/>bedrock:InvokeModel*, logs:CreateLogStream/PutLogEvents"]
        deny["Deny: iam, sts, secretsmanager, dynamodb,<br/>events, states, scheduler, lambda, s3, kms"]
    end
    ex["explore role"] --> p1["explore profiles only"]
    im["implement role"] --> p2["implement profiles only"]
    rw["rework role"] --> p3["rework profiles only"]
    rv["review role"] --> p4["review profiles only"]
    vf["verify role"] --> none["no Bedrock"]
    ex & im & rw & rv & vf --- boundary
```

- **One execution role per Task**, under one boundary. An agent Task may invoke only its own application inference profiles, and the underlying models only through them (`bedrock:InferenceProfileArn` condition). Verify's role has no Bedrock access. No role has S3, DynamoDB, EventBridge or Secrets Manager access. Roles get no `GetInferenceProfile`: agents stay invoke-only (ADR-0006).
- **Runner Lambda**: `RunMicrovm` on `sf-runner-*` images, Get, AuthToken and Terminate on MicroVMs, `PassRole` for the five execution roles to Lambda only, `PassNetworkConnector` for the egress and ingress connectors, and read/put on `runs/*`.
- **Core Lambda**: the Ledger, `runs/*` and `snapshots/*`, put events on the bus, the App key, create and update Runner images, pass the snapshot build role, and terminate MicroVMs.
- **Event bus**: a resource-policy deny on `PutEvents` for everyone but the core role, so nothing else in the account can start a Run.

## Runner egress (ADR-0006)

```mermaid
flowchart LR
    vm["MicroVM<br/>SG: TCP 443 out,<br/>DNS to VPC resolver only,<br/>no ingress"]
    dns["Route 53 Resolver<br/>DNS Firewall"]
    bep["bedrock-runtime<br/>interface endpoint<br/>policy: InvokeModel* by agent roles"]
    s3e["S3 gateway endpoint<br/>policy: Get/Put runs/*"]
    nfw["Network Firewall (per AZ)<br/>strict order, default drop + alert<br/>pass: registry.npmjs.org<br/>TLS_SNI AND resolved-IP"]
    nat["NAT gateway"]
    npm((registry.npmjs.org))
    logs[["alert log + query log<br/>→ BlockedEgressAlarm"]]

    vm -- "DNS" --> dns
    dns -- "allow: npm, bedrock-runtime,<br/>artifact bucket (+CNAME chain)<br/>else NXDOMAIN" --> vm
    vm --> bep
    vm --> s3e
    vm -- "0.0.0.0/0" --> nfw --> nat --> npm
    nfw -.-> logs
    dns -.-> logs
```

- **Defense in depth.** DNS Firewall answers only for allowed names. Network Firewall passes a TLS flow only when its SNI names an allowed domain *and* its destination is an IP the VPC's resolver returned for that domain. That blocks bare-IP connections, forged-SNI connections and outside resolvers. Each block is logged and alarmed. The live contract test confirmed this on 2026-12-03.
- **Bedrock and S3 never cross the firewall.** They are reached on VPC endpoints whose policies admit only the agent roles and `runs/*`.
- **No inbound path.** The connector's security group has no ingress rules. The only way in is Lambda's managed HTTP ingress with a JWE token, which only the runner Lambda can mint.
- **Container images can't be pulled.** The Runner reaches only npm, so a Check recipe can use only images built in the VM.
- Adding a domain is a reviewed change to `RUNNER_INTERNET_ALLOW_LIST` *and* `RUNNER_ALLOWED_DOMAINS`.

## The merge gate

On an Autonomous repo, what stands between an agent and `main` is:

1. **Verify**, run by the factory with no agent present, using the Check recipe read from `main` and judged by exit status (ADR-0003). The result is posted as the `factory/verify` check run.
2. **Review**, an agent Run judging the diff against the Ticket, steered only by guidance read from `main`. It checks out exactly the commit Verify passed, the one its verdict is posted on and the merge would land, never a branch tip pushed since (#36).
3. **The human-merge rule** (`src/core/human-merge.ts`, ADR-0004, #18). Verify runs what the PR brings, its scripts and tests, so the factory never merges a PR whose diff:
   - changes a **Protected path**: `.factory/**` (always), any `package.json`, `tsconfig*.json`, or Vitest, Vite, Jest, Playwright, Cypress, Mocha or ESLint config;
   - deletes a test file, or renames one out of the test globs;
   - adds a skip or narrowing marker to a test file (`it.skip`, `describe.only`, `xit`, `pytest.mark.skip`, `t.Skip` and so on), or changes a test file GitHub gives no patch for;
   - is too large for GitHub's compare to list in full.

   The rule is checked in the core, from GitHub's diff, at Verify time (for the label) and again at merge time (for the decision).
4. **Required independent checks**, on a repo whose registry entry names them (ADR-0019). Before any fast-forward, the commit `main` would become must have passed each one: a check run of that name, from the GitHub App the entry names (for example `independent-check` from `github-actions`), concluded `success`. The factory's own App can't satisfy one, and nor can anything inside a Runner. A check still running holds the PR's place in the merge lane, and the sweep looks again. A failed one, or one that hasn't passed within the repo's timeout (30 minutes by default), goes to a human. On such a repo, `.github/workflows/**` and `.github/actions/**` are Protected paths too. Branch protection on `main` requires the same check from the same App, so GitHub refuses the fast-forward if the core ever skipped it (`scripts/independent-check/`, prepared and not yet applied).
5. **The fast-forward compare-and-swap**, so `main` becomes exactly the commit Verify tested.

The registry (`src/config/target-repos.ts`) decides which repos are Autonomous, and which checks their merges need. It is reviewed with the factory. No file in a Target repo can change that.

## Accepted residual risks

These risks were accepted by the owner (ADR-0005, ADR-0006). Revisit them when the named issue or condition changes:

| Risk | Status |
|---|---|
| Code under test has Docker in Verify, so it could take over the VM and forge the exit status | Accepted 2026-12-06. A PR can already weaken its own tests. The human-merge rule and review are the real gate. Verify's role and token reach nothing. Since ADR-0019, a repo can require an independent check from another App, which a forged status alone can't satisfy. That is not yet on for any repo (`rddefauw/cohort-005-project` has the workflow and branch-protection script prepared), so the risk stands there until it is. |
| A required independent check runs what the PR brings, as Verify does | Accepted (ADR-0019). It closes a forged status, not weakened tests: those are still the human-merge rule's and review's. |
| Snapshot image builds use Lambda's default internet egress, outside the firewall | Accepted (#12) |
| The job token is in `runHookPayload` (so possibly in CloudTrail) and in `runner.json` | Accepted (#12). It reaches one disposable VM's agentd. |
| DNS Firewall association `mutationProtection: DISABLED` | Accepted (#12) |
| Resolved-IP validation at `ALERT` at the policy level | Decided after the first deploy: the rule-level match and the default drop already block, and the blocks reach the log |
| Single NAT gateway | An outage in its AZ stops Runner egress |
| Semantic weakening a diff rule can't see (for example, a test helper that always passes) | Covered only by review, and by a human deciding which repos are Autonomous |
