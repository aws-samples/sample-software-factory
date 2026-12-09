# 01 Architecture

## System context

```mermaid
flowchart TB
    collab([Collaborator<br/>write access to the Target repo])
    owner([Factory owner<br/>deploys, answers alarms])
    subgraph github [GitHub]
        repo[(Target repo<br/>Issues, branches, PRs, main)]
        app[GitHub App<br/>installation tokens]
    end
    subgraph factory [Software Factory, one AWS account]
        f[SoftwareFactory stack]
    end
    bedrock[Amazon Bedrock<br/>Claude via inference profiles]
    npm[registry.npmjs.org]
    sns[SNS alarm topic]

    collab -- "Tickets, Task labels, PR comments,<br/>human merges" --> repo
    f -- "polls activity; writes as the App" --> repo
    f -- "mints scoped tokens<br/>with the App key" --> app
    f -- "agent Runs only" --> bedrock
    f -- "Runner egress allow-list" --> npm
    f --> sns --> owner
    owner -- "cdk deploy" --> f
```

The factory exposes no inbound endpoint: no API Gateway, function URL, webhook receiver or public bucket. Intake is a poll, so everything the factory does starts on a schedule or inside the factory.

## AWS deployment

One CDK app (`infra/app.ts`) deploys one stack, `SoftwareFactory`, in us-west-2. Humans deploy it, never agents.

```mermaid
flowchart TB
    subgraph clocks [EventBridge Scheduler]
        poll["PollSchedule<br/>every 1 min"]
        sweep["SweepSchedule<br/>every 5 min"]
        snap["SnapshotSchedule<br/>every 10 min"]
    end

    core["CoreFunction<br/>Lambda, container image, 5 min timeout<br/>poll, sweep, snapshotTick,<br/>runFinished, runFailed, runHeartbeat"]
    secret[("Secrets Manager<br/>GitHub App private key")]
    ledger[("DynamoDB Ledger<br/>pk/sk, PITR, retained")]
    s3[("S3 RunArtifacts<br/>runs/ 30 d, snapshots/ 7 d")]
    bus{{"EventBridge bus<br/>'Run started'"}}
    dlq[["SQS dead-letter queue"]]
    wf["RunWorkflow<br/>Step Functions Standard, 3 h timeout"]
    runnerFn["RunnerFunction<br/>Lambda: start, check, collect"]

    subgraph vpc [Runner egress VPC, two AZs]
        direction TB
        subgraph runnerSubnet [runner subnets, isolated]
            vm["Lambda MicroVM<br/>from the repo's snapshot"]
            bedrockVpce["bedrock-runtime<br/>interface endpoint"]
            s3gw["S3 gateway endpoint<br/>runs/* only"]
        end
        subgraph fwSubnet [firewall subnets]
            nfw["Network Firewall<br/>one per AZ"]
        end
        subgraph natSubnet [public subnet]
            nat["NAT gateway"]
        end
        dnsfw["Route 53 Resolver<br/>DNS Firewall allow-list"]
    end

    images["Lambda MicroVM images<br/>sf-runner-&lt;repo&gt;"]
    alarms["CloudWatch alarms<br/>SNS topic"]

    poll --> core
    sweep --> core
    snap --> core
    core --> secret
    core <--> ledger
    core <--> s3
    core -- PutEvents --> bus
    bus -- "rule RunStarted" --> wf
    bus -.-> dlq
    wf --> runnerFn
    wf -- "runHeartbeat, runFinished, runFailed" --> core
    runnerFn -- "RunMicrovm, CreateMicrovmAuthToken" --> vm
    runnerFn <--> s3
    core -- "CreateMicrovmImage / Update" --> images
    images -.-> vm
    vm --> bedrockVpce
    vm --> s3gw --> s3
    vm --> nfw --> nat --> internet((npm registry))
    vm -.DNS.-> dnsfw
    core -. logs .-> alarms
    wf -. metrics .-> alarms
```

### Resources

| Resource | Purpose | Defined in |
|---|---|---|
| `CoreFunction` | Every core entry point. The only reader of the GitHub App key. Builds Runner snapshots and terminates swept Runs. | `infra/factory-stack.ts`, `src/lambda/core-handler.ts` |
| `RunnerFunction` | Drives one Run's MicroVM from outside: start, check, collect. Mints the Runner's presigned URLs. Holds no GitHub key, and has no Ledger or bus access. | `infra/microvm-runner.ts`, `src/lambda/runner-handler.ts` |
| `Ledger` (DynamoDB) | All coordination state (doc 05). Point-in-time recovery is on, and the table is retained on stack delete. | `infra/factory-stack.ts` |
| `RunArtifacts` (S3) | Each Run's start request, seed, Runner state, bundle and result, plus snapshot build inputs. SSE-S3, TLS only, all public access blocked. | `infra/factory-stack.ts` |
| `Bus` + `RunStarted` rule | Starts one workflow execution per started Run. Only the core role may put events on the bus (a resource-policy deny). Undeliverable events go to a dead-letter queue. | `infra/factory-stack.ts` |
| `RunWorkflow` (Step Functions) | One execution per Run: start, check, heartbeat, collect, then `runFinished`, or `runFailed` on any error (doc 03). | `infra/factory-stack.ts` |
| Egress VPC, Network Connector, DNS Firewall, Network Firewall, Bedrock and S3 endpoints | The Runner's only network path (doc 06). | `infra/microvm-runner.ts`, `infra/runner-egress-firewall.ts` |
| Execution roles (one per Task) and permissions boundary | What a MicroVM can do with AWS. These roles are treated as agent-readable. | `infra/microvm-runner.ts` |
| Application inference profiles | One per agent Task and model, so each Task's role invokes only its own profiles and spend shows per Task. | `infra/inference-profiles.ts` |
| Alarms + SNS topic | Failed, stuck, stranded-Ticket, stalled-intake, intake-behind, starved-queue, deferred-writes, blocked-egress, and Bedrock spend per profile (doc 07). | `infra/operational-alarms.ts`, `infra/bedrock-spend-alarms.ts` |

Both Lambdas share one container image (`docker/lambda.Dockerfile`), because they need `git`. Each runs a different entry point.

### Stack parameters and deploy-time context

| Setting | Kind | Default | Effect |
|---|---|---|---|
| `TargetRepo` | CFN parameter | (required) | The `owner/name` the factory polls and works on, or several joined by commas with no spaces, up to 1,024 characters (ADR-0018). The App must be installed on each. |
| `AdminRoleArn` | CFN parameter | (required) | The one human role, besides the core's, allowed to read or manage the App key. |
| `GitHubAppId` | CFN parameter | (required) | The ID of your GitHub App for the factory. |
| `-c agent=` | CDK context | `claude-code` | `stub` or `load-stub` replaces the agent, for tests and load tests. |
| `-c maxConcurrentRuns=` | CDK context | 10 | The global slot cap. |
| `-c githubHourlyWriteBudget=` | CDK context | 450 | The hourly write budget (ADR-0011). |

What makes a repo **Autonomous**, its models per Task, its concurrency share and its **Protected paths** are not deploy-time settings. They live in `src/config/target-repos.ts`, which is reviewed and baked into the image, so no deploy parameter or file in a Target repo can make a repo Autonomous.

### Several Target repos in one deployment

`TargetRepo` says which repos one deployment works on; the registry says how (ADR-0018). Each listed repo gets:

- **Its registry entry**, looked up by name. A listed repo with no entry is not Autonomous, runs on the default models, and has a share of 1.
- **Its own snapshot**: a MicroVM image per repo (`sf-runner-<repo>-<hash>`), rebuilt on its own schedule. One repo's failed build doesn't hold up the others.
- **Its own merge lane** in the Ledger (ADR-0008).
- **Its share of slots**: at most ceil(share x cap) of the global cap. With every share at 1, one repo's burst can take every slot, so set a share below 1 for each repo in a fleet.
- **Its own listings and tokens.** Each poll lists every repo, one after another, with a token minted for that repo alone. A repo the App can't reach fails the whole poll, and the stalled-intake alarm fires.

The core checks the list at each invocation and refuses a malformed or repeated repo. Every GitHub request's log entry names its repo, so the load report counts requests per repo.

## Ports and adapters

The core is hexagonal. `src/core/ports.ts` defines four ports, and `npm run check:core` enforces that `src/core` imports nothing from outside itself.

```mermaid
flowchart LR
    subgraph core [src/core: pure domain logic]
        fc["factory-core.ts<br/>poll, sweep, runFinished,<br/>runFailed, runHeartbeat"]
        tr["target-repos.ts<br/>registry"]
        hm["human-merge.ts<br/>protected paths, test rules"]
        wb["write-budget.ts<br/>reservation, admission"]
        sn["snapshots.ts<br/>rebuild policy"]
    end

    gp{{GitHubPort}}
    rp{{RunnerPort}}
    lp{{LedgerPort}}
    cp{{ClockPort}}
    sp{{SnapshotPort}}

    fc --- gp & rp & lp & cp
    sn --- sp & cp

    subgraph real [src/adapters: on AWS]
        paced["pacedGitHub<br/>(write pacing)"] --> gha["GitHubAppAdapter<br/>InstallationTokens, ListingCache"]
        wr["WorkflowRunner<br/>seed to S3, 'Run started' event"]
        ddb["DynamoDbLedger<br/>+ logRunOutcomes"]
        mvs["MicrovmSnapshots"]
    end
    subgraph fakes [src/fakes: in tests]
        fg[FakeGitHub]
        fr[FakeRunner]
        fl[FakeLedger]
        fcl[FakeClock]
        fs[FakeSnapshots]
    end

    gp -.-> paced
    gp -.-> fg
    rp -.-> wr
    rp -.-> fr
    lp -.-> ddb
    lp -.-> fl
    cp -.-> fcl
    sp -.-> mvs
    sp -.-> fs
```

Each port has a shared contract suite in `test/contracts/*.contract.ts`. It runs against the fake on every `npm test`, and against the real adapter when you opt in (see `README.md`). The fakes therefore behave like the real adapters, and the core tests in `test/core/` exercise real factory behaviour.

The Runner has a second, thinner interface, `RunnerBackend` (`src/adapters/runner-backend.ts`): start, check, collect, terminate. The Run workflow drives it through the runner Lambda. `MicrovmRunner` implements it on Lambda MicroVMs, and `StubRunnerBackend` implements it in process.

```mermaid
flowchart LR
    core[core] -- "RunnerPort.start" --> wr[WorkflowRunner]
    wr -- "start.json + seed.bundle" --> s3[(S3)]
    wr -- "'Run started'" --> wf[Run workflow]
    wf -- "start / check / collect" --> rb{{RunnerBackend}}
    rb -.-> mv[MicrovmRunner]
    rb -.-> st[StubRunnerBackend]
    mv -- "result.json, commits.bundle" --> s3
    wf -- runFinished --> core
    core -- "RunnerPort.fetch*" --> wr
    wr -- reads --> s3
```

## Code layout

| Path | Contents |
|---|---|
| `src/core/` | The factory core and its ports. No I/O. |
| `src/config/target-repos.ts` | The Target repo registry, the only place a repo becomes Autonomous. |
| `src/adapters/github-app/` | GitHub App adapter, installation token cache, listing cache (ETags), paced writer. |
| `src/adapters/dynamodb-ledger.ts` | The Ledger on DynamoDB. |
| `src/adapters/workflow-runner.ts`, `runner-backend.ts`, `stub-runner.ts` | The Runner port on AWS and its backends. |
| `src/adapters/microvm/` | The MicroVM Runner, agentd client, snapshot builder, prompts, limits, Runner logs. |
| `src/lambda/` | The two Lambda entry points. |
| `src/fakes/` | In-memory fakes of each port. |
| `runner/image/` | The per-repo Runner snapshot: `Dockerfile`, agentd, and the `prepare`, `agent`, `deliver`, `start` and `warm` scripts. |
| `infra/` | The CDK app. |
| `scripts/sim/` | Discrete-event simulations of the real core under load (`docs/research/*-results.md`). |
| `scripts/load/` | Live load-test driver, report and teardown (`docs/research/load-test-*.md`). |
| `spike/runner-microvm/` | The Runner spike that ADR-0005 is based on. |
