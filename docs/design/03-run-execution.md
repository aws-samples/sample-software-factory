# 03 Run execution

A Run that holds a slot is started by `RunnerPort.start`. On AWS that is the `WorkflowRunner`, which hands the Run to a Step Functions execution. The execution drives the Run's MicroVM through the runner Lambda, then hands the Run back to the core. This document follows one Run from start to end.

## End-to-end sequence

```mermaid
sequenceDiagram
    autonumber
    participant C as Core Lambda
    participant L as Ledger
    participant G as GitHub
    participant S3 as S3 runs/<runId>/
    participant EB as EventBridge
    participant WF as Run workflow
    participant R as Runner Lambda
    participant VM as MicroVM (agentd)

    C->>L: acquireSlot(runId, cap, repoCap)
    L-->>C: acquired
    opt Verify
        C->>G: changedFiles: label PR if human merge needed
        C->>G: readFile(main, .factory/check.sh)
    end
    opt agent Task
        C->>G: readTicket (title, body)
    end
    C->>G: fetch seed: bundle since the snapshot's main commit (read-only token)
    C->>S3: put seed.bundle, start.json
    C->>EB: PutEvents "Run started" {runId}
    EB->>WF: StartExecution {runId}

    WF->>R: start
    R->>S3: get start.json
    R->>VM: RunMicrovm(snapshot version, Task's role, egress connector, runHookPayload = job token)
    R->>S3: put runner.json {microvmId, endpoint, phase: boot}

    loop every 30 s until done
        WF->>R: check
        R->>VM: GET /health, start or poll jobs (JWE + job token)
        Note over R,VM: boot → prepare → work → deliver or report → done<br/>short phases run back to back within 20 s
        R->>S3: put runner.json (phase)
        R-->>WF: {done}
        WF->>C: runHeartbeat
        C->>L: heartbeat(runId)
    end

    WF->>R: collect
    R->>S3: get commits.bundle (implement/rework): head read from the bundle
    R->>S3: put result.json
    WF->>C: runFinished
    C->>S3: get result.json (+ bundle)
    C->>VM: TerminateMicrovm
    C->>G: first write: push / check run / review / comment (deferrable)
    C->>L: recordOutcome
    C->>L: release Claim, claim follow-up or Handoff, releaseSlot
    C->>L: startQueued: hand freed slot to the queue in stage order
```

Step Functions history holds only the Run's ID and whether it is done. Start requests, seeds, Ticket text and results live in S3 under `runs/<runId>/`, so nothing a Runner produced enters workflow state.

## The Run workflow

`RunWorkflow` (Step Functions Standard) in `infra/factory-stack.ts`:

```mermaid
stateDiagram-v2
    [*] --> StartRunner
    StartRunner --> CheckRunner
    CheckRunner --> RunnerHeartbeat
    RunnerHeartbeat --> RunnerDone
    state RunnerDone <<choice>>
    RunnerDone --> WaitForRunner: done = false
    WaitForRunner --> CheckRunner: 30 s
    RunnerDone --> CollectRunner: done = true
    CollectRunner --> RunFinished
    RunFinished --> RunDone
    RunDone --> [*]

    StartRunner --> ReleaseFailedRun: any error
    CheckRunner --> ReleaseFailedRun: any error
    RunnerHeartbeat --> ReleaseFailedRun: any error (after 3 tries)
    CollectRunner --> ReleaseFailedRun: any error
    RunFinished --> ReleaseFailedRun: unretried error
    ReleaseFailedRun --> RunFailed
    RunFailed --> [*]

    note right of RunFinished
        Retries:
        GitHubTransientError and Lambda service errors,
        3 tries, 2 s doubling, full jitter (ADR-0014).
        GitHubWriteDeferred and GitHubRateLimitedError,
        100 tries, 20 s ×1.5, at most 60 s, full jitter, about 1 h (ADR-0011).
    end note
```

`ReleaseFailedRun` calls the core's `runFailed`, which terminates the MicroVM, records `failed`, frees the Claim and slot, and retries the Run, or finishes it again if its outcome was already recorded (doc 07). `RunFailed` is a Fail state, so every such execution counts in `ExecutionsFailed`, and the failed-Run alarm sees it, unless `runFailed` finished the Run again (doc 07).

### Time bounds

Each bound backs up the one before it, and all of them sit well under Lambda MicroVMs' 8-hour cap (`src/adapters/microvm/limits.ts`):

| Bound | Value | Enforced by |
|---|---|---|
| Runner boot | 5 min to agentd ready | `check` terminates the MicroVM |
| Agent job | explore and review 30 min, 60 turns. implement 90 min, 200 turns. rework 90 min, 150 turns. | agentd kills the job, and Claude Code stops at `--max-turns` |
| Run budget | 2 h from launch | `check` terminates the MicroVM |
| MicroVM maximum duration | 2.5 h | Lambda, even if the factory is down |
| Idle policy | suspend after 15 min idle, terminate 15 min later | Lambda |
| Workflow timeout | 3 h | Step Functions. The sweep reclaims the Run when heartbeats stop. |
| Heartbeat timeout | 5 min since the last heartbeat | The sweep |

## The Runner: MicroVM phases

`MicrovmRunner` (`src/adapters/microvm/microvm-runner.ts`) keeps each Run's progress in `runs/<runId>/runner.json` and moves it through phases, one agentd job at a time:

```mermaid
stateDiagram-v2
    [*] --> boot: RunMicrovm
    boot --> prepare: agentd /health ready<br/>start prepare.sh
    boot --> failed: not ready in 5 min
    prepare --> work: exit 0<br/>start agent.sh or Check recipe
    prepare --> failed: exit ≠ 0
    work --> done: Verify: any exit<br/>(0 = success, else failure)
    work --> deliver: implement/rework, exit 0<br/>mint PUT URL, start deliver.sh
    work --> report: explore/review, exit 0<br/>cat out/report.json
    work --> failed: agent exit ≠ 0
    deliver --> done: exit 0
    report --> done: valid JSON
    deliver --> failed: exit ≠ 0
    report --> failed: not JSON
    done --> [*]: collect writes result.json
    failed --> [*]: check throws → runFailed

    note left of work
        Each check also fails the Run if the
        2 h budget is spent or the MicroVM is
        TERMINATED, FAILED or SUSPENDED.
    end note
```

| Phase | Job (as the unprivileged `factory` user) | What the factory reads |
|---|---|---|
| prepare | `prepare.sh`: fetch the seed through a presigned GET URL (10 min, one key), unbundle the objects only, set `origin/main` and the branch from SHAs the factory recorded, check out | exit status |
| work, Verify | The Check recipe from `main`, passed in the environment and run from a temp file | **exit status only**, plus a tail of output for the summary |
| work, agent | `agent.sh`: Claude Code, prompted on stdin | exit status |
| deliver | `deliver.sh`: check that the head descends from `BASE_SHA`, then bundle `BASE_SHA..HEAD` and PUT it through a presigned URL minted only now | the bundle itself: exactly one ref, built on `BASE_SHA` |
| report | `cat out/report.json` | the JSON, validated by the factory |

agentd (`runner/image/agentd.mjs`) is the in-VM exec server. It listens on loopback, behind Lambda's managed HTTP ingress, which admits only requests with a JWE token from `CreateMicrovmAuthToken`. Every job request must also carry the Run's job token, a 32-byte random value that reaches agentd only through the `/run` lifecycle hook payload before any job runs. A check that looks for a job agentd doesn't show yet (a 404, 502 or 503) treats it as "not seen" for 30 s before failing the Run (#32).

## Agent Tasks

`runner/image/agent.sh` runs Claude Code on Bedrock:

- **Model.** Every model alias resolves to the Task's own application inference profile for the Run's model (`MODEL_ARN`). The execution role can invoke only those profiles, through the `bedrock-runtime` interface endpoint.
- **Isolation from the branch under work.** Claude Code runs in bare mode, with user settings only, a strict MCP config and `CLAUDE_CODE_DISABLE_CLAUDE_MDS`. Nothing in the checkout (CLAUDE.md, hooks, skills, MCP servers) loads. The repo's `CLAUDE.md` and `AGENTS.md` are read from `MAIN_SHA`, the base branch as the factory recorded it, and appended to the system prompt from a file outside the checkout.
- **Bounds.** `--max-turns` per Task. Hitting it, or any error result, fails the Run. The agent's own claim of success decides nothing: the factory judges the work from outside.
- **Prompts** (`src/adapters/microvm/prompts.ts`) carry the Ticket and what the Triggers asked for: explore's findings, Verify's summary, review findings, a collaborator's comment, the stale bundle, or `main`'s tip to merge.

`AGENT_MODE` swaps Claude Code for `stub-agent.mjs`, which makes a fixed commit (`stub`) and also passes every review (`load-stub`). Load tests use it to reach the merge with no Bedrock spend.

## Runner snapshots

Each Target repo has a Lambda MicroVM image, `sf-runner-<repo>`. Each version of it is a snapshot of a booted Runner: the checkout of `main` with `npm ci` done, Claude Code, agent-browser and Chrome, dockerd and Postgres running, and the repo's checks warmed.

```mermaid
flowchart LR
    tick["snapshotTick<br/>every 10 min"] --> due{"rebuild due?"}
    due -- "no build yet; main moved and<br/>≥ 30 min since last; ≥ 23 h old;<br/>image definition changed;<br/>failed and ≥ 30 min" --> build
    due -- otherwise --> skip([skip])
    build["core: fetch bundle of main<br/>(read-only token), zip with runner/image"] --> s3[(S3 snapshots/)]
    s3 --> create["CreateMicrovmImage /<br/>UpdateMicrovmImage<br/>(build role)"]
    create --> lambda["Lambda builds:<br/>Dockerfile → start.sh → /ready →<br/>/validate (warm.sh) → snapshot"]
    lambda --> version["new image version<br/>description: main SHA + definition hash"]
    version --> runs["new Runs start from it;<br/>seed = delta since its main SHA"]
```

- The base image is `public.ecr.aws/lambda/microvms:al2023-minimal`, for its snapshot-safe OpenSSL (ADR-0005, condition 3). It is x86_64, because Chrome for Testing has no linux-arm64 build.
- `start.sh` starts agentd, dockerd (published ports on loopback) and Postgres. agentd answers `/ready` only once all three are up. If any fails, `/ready` answers 500 and the build fails, so no Run starts from a broken snapshot.
- `warm.sh` runs the Check recipe once in the `/validate` hook. The first check after a restore took 58 s cold and 4.7 s warm.
- A build that is still `building` after 2 h is presumed lost and started over. Builds never overlap.
- Snapshot builds use Lambda's default internet egress, not the Runner's firewall (an accepted residual risk, ADR-0005).

The seed a Run gets is a bundle of what is newer than the snapshot's `main` commit: the branch's commits and `main`'s new ones. Starting from a fresh snapshot costs one small download.
