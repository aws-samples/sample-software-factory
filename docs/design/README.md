# Software Factory: design

This is the factory's design as built, written for someone who has to change it. It describes the system as it stands. The *why* behind each decision lives in the ADRs (`docs/adr/`), and the measurements behind them live in `docs/research/`. Terms in **bold** are defined in `GLOSSARY.md`, and this document uses them as defined there.

Diagrams are Mermaid, which GitHub renders inline.

| Document | What it covers |
|---|---|
| [01 Architecture](01-architecture.md) | System context, AWS deployment, components, ports and adapters, code layout |
| [02 Ticket lifecycle](02-ticket-lifecycle.md) | Intake, Triggers, Tasks, Handoffs, and how a Ticket goes from filed to merged or escalated |
| [03 Run execution](03-run-execution.md) | The Run workflow, the runner Lambda, MicroVM phases, snapshots, and agent Tasks |
| [04 Scheduling and merging](04-scheduling-and-merging.md) | Claims, slots, the queue and stage order, the write budget and admission, the merge lane |
| [05 Ledger data model](05-ledger-data-model.md) | DynamoDB items, S3 artifacts, and which writes are atomic |
| [06 Security](06-security.md) | Trust boundaries, credentials, IAM, Runner egress, and the merge gate |
| [07 Reliability and operations](07-reliability-and-operations.md) | Failure handling, retries, the sweep, crash safety, alarms, logs, and tests |

## The factory in one page

Humans file **Tickets** on GitHub. The factory polls GitHub, turns a collaborator's intent into **Triggers**, and runs each **Task** (explore, implement, Verify, review, rework) as a **Run** in a disposable Lambda MicroVM, the **Runner**. When a Run ends, the factory raises the next Trigger itself, a **Handoff**, so a Ticket moves through the chain with no label writes. On an **Autonomous** repo, a PR that passes Verify and review joins its repo's **merge lane**, and the factory fast-forwards `main` to the exact commit Verify passed. Anything the factory can't finish goes to a human through **Escalation**.

```mermaid
flowchart LR
    human([Collaborator]) -- "files Ticket, applies Task label,<br/>comments on PR" --> gh[(GitHub<br/>Target repo)]
    subgraph aws [AWS account, us-west-2]
        core["Core Lambda<br/>(all decisions)"]
        ledger[(DynamoDB<br/>Ledger)]
        wf["Run workflow<br/>(Step Functions)"]
        runner["Runner Lambda"]
        vm["Lambda MicroVM<br/>(the Runner)"]
        bedrock["Amazon Bedrock"]
        s3[(S3<br/>Run artifacts)]
    end
    core -- "poll activity, push, PRs,<br/>check runs, reviews, merges" --> gh
    core <--> ledger
    core -- "Run started" --> wf
    wf --> runner --> vm
    vm -- "Claude Code" --> bedrock
    vm <-- "seed / bundle<br/>(presigned URLs)" --> s3
    wf -- "runFinished / runFailed" --> core
    core <--> s3
```

The main design choices, each with its ADR:

- **The core decides everything, behind ports.** `src/core` is pure domain logic with no AWS SDK in it. It reaches GitHub, the Runner, the Ledger and the clock only through `src/core/ports.ts`, so the whole factory runs in tests against in-memory fakes.
- **The Runner holds no credentials that matter.** The Runner never holds a GitHub credential. Every GitHub write happens in the core Lambda with a short-lived installation token scoped to one step (ADR-0001, ADR-0013). The Runner's egress is an allow-list behind DNS Firewall and Network Firewall (ADR-0006).
- **Outcomes are observed from outside.** Nothing inside a MicroVM can end a Run or report its result. Verify's result is the Check recipe's exit status as the factory saw it (ADR-0003, ADR-0005).
- **Handoffs are internal events** (ADR-0002). GitHub's write budget is reserved for work humans see.
- **The Ledger is the only coordination point.** Claims, slots, the queue, merge lanes, the poll cursor and the write budget are all conditional or transactional DynamoDB writes. No process holds a lock, so a crash anywhere is recovered by the next poll or sweep (ADR-0016).
- **Merges are fast-forwards** of `main` to a Verified commit, ordered by a per-repo merge lane (ADR-0004, ADR-0008, ADR-0010).
- **Scarce resources are budgeted.** The factory budgets concurrency slots, GitHub writes per hour and Runs per Ticket. When it runs out of any of them, it queues the work or escalates the Ticket (ADR-0009, ADR-0011, ADR-0012).

## How this maps to the reference factory's components

The AI Hero course names five components (see `AGENTS.md`). In this factory:

| Component | Here | Notes |
|---|---|---|
| Ticket tracker | GitHub Issues on the Target repo | Read by polling, with a cursor (ADR-0007). Human intent only. Handoffs never touch it (ADR-0002). |
| Git host | GitHub | GitHub App tokens are minted outside the Runner. Merges are fast-forwards, not the merge queue (ADR-0001, ADR-0004). |
| Orchestrator | Core Lambda + DynamoDB Ledger + Step Functions | The core schedules (Claims, slots, stage order, admission). Step Functions drives one Run's lifecycle. |
| Runner | Lambda MicroVMs | Per-repo snapshot, about 3 s to start, with Docker and Postgres inside (ADR-0005). |
| Observability | CloudWatch Logs, metrics and alarms, Step Functions history | Structured core log entries feed the alarms (doc 07). |
