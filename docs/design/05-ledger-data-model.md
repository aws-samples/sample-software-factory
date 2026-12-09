# 05 Ledger data model

All coordination state is in one DynamoDB table with string keys `pk` and `sk` (`src/adapters/dynamodb-ledger.ts`). Run payloads are in S3. The table has no GSIs: every list is a `Query` on one partition key. The adapter can prefix every key, so contract tests can share a dev table, but production uses no prefix.

## Items

In the diagram, `partitionKey` and `sortKey` are the table's `pk` and `sk`. The table holds no foreign keys: the lines show which item refers to which.

```mermaid
erDiagram
    TICKET ||--o| RUN : "activeRunId"
    TICKET ||--o{ TRIGGER : "pending (coalesced)"
    RUN ||--|{ TRIGGER : "triggers"
    RUN ||--o| QUEUE : "while waiting"
    RUN ||--o| SLOT : "while running"
    SLOTS_COUNTER ||--o{ SLOT : "counts"
    SLOTS_REPO ||--o{ SLOT : "counts per repo"
    LANE_ENTRY }o--|| LANE_TURN : "one holds"
    LANES ||--o{ LANE_ENTRY : "repos with lanes"

    TRIGGER {
        string partitionKey "TRIGGER#<triggerId>"
        string sortKey "TRIGGER"
    }
    TICKET {
        string partitionKey "TICKET#<owner/name>#<n>"
        string sortKey "TICKET"
        string activeRunId "the Claim"
        list pending "coalesced Triggers"
        number runCount
        number laneRunCount
        number version "optimistic lock"
    }
    RUN {
        string partitionKey "RUN#<runId>"
        string sortKey "RUN"
        string task
        list triggers
        number runNumber
        number laneRunNumber
        string startedAt
        string slotAcquiredAt
        string runnerStartedAt
        string outcome "set once"
        string prUrl
        map bundle "stale and push-refused"
        string finishedAt
        number durationMs
    }
    QUEUE {
        string partitionKey "QUEUE"
        string sortKey "<runId>"
        string enqueuedAt
        number seq
    }
    SLOT {
        string partitionKey "SLOT"
        string sortKey "<runId>"
        string lastSeenAt "heartbeat"
    }
    SLOTS_COUNTER {
        string partitionKey "SLOTS"
        string sortKey "COUNTER | REPO#<repo> | QUEUESEQ"
        number held
    }
    LANE_ENTRY {
        string partitionKey "LANE#<repo>"
        string sortKey "ENTRY#<ticket>"
        map entry "pr, headSha, prUrl"
        string state "ready | away | waiting"
        string since
    }
    LANE_TURN {
        string partitionKey "LANE#<repo>"
        string sortKey "TURN"
        string id
        number ticket
        string runId
        string since
    }
    LANES {
        string partitionKey "LANES"
        string sortKey "<repo>"
    }
    POLL_CURSOR {
        string partitionKey "POLL"
        string sortKey "CURSOR"
        string at
    }
    GITHUB_WRITES {
        string partitionKey "GITHUB_WRITES"
        string sortKey "APP#<appId>"
        string nextSendAt
        list buckets "5-min buckets, last hour"
        number version
    }
```

| Item | Key | What it holds | Written by |
|---|---|---|---|
| Trigger | `TRIGGER#<id>` / `TRIGGER` | Existence only: the dedupe record | `claim` |
| Ticket | `TICKET#<repo>#<n>` / `TICKET` | The Claim (`activeRunId`), coalesced Triggers, Run counts, version | `claim`, `claimFollowUp`, `release` |
| Idle Ticket | `IDLE` / `<repo>#<n>` | The Run whose Claim was released, and when (ADR-0017) | `release`. Deleted by `claim`, `claimFollowUp`, and `forgetIdleTicket` (conditional on the Run). |
| Run | `RUN#<runId>` / `RUN` | The Run record and, once, its outcome | `claim`, `acquireSlot`, `heartbeat` (first), `recordOutcome` |
| Queue entry | `QUEUE` / `<runId>` | When it was queued, and a sequence number for claim order | `claim`, `enqueue`. Deleted by `acquireSlot` and `releaseSlot`. |
| Slot | `SLOT` / `<runId>` | Last heartbeat | `acquireSlot`, `heartbeat`. Deleted by `releaseSlot`. |
| Slot counters | `SLOTS` / `COUNTER`, `REPO#<repo>` | Slots held, globally and per repo | `acquireSlot`, `releaseSlot` |
| Queue sequence | `SLOTS` / `QUEUESEQ` | A counter | `ADD` before each Claim |
| Lane entry | `LANE#<repo>` / `ENTRY#<ticket>` | The PR and head to merge, state, and when it last changed | `enqueueMerge`, `endMergeTurn`, `leaveMergeLane` |
| Lane turn | `LANE#<repo>` / `TURN` | Which Ticket holds the turn, and its Run | `takeMergeTurn`, `setMergeTurnRun`, `endMergeTurn` |
| Lane index | `LANES` / `<repo>` | Repos that have lanes | `enqueueMerge` |
| Poll cursor | `POLL` / `CURSOR` | Where the next poll reads from | `advancePollFrom` (never backwards) |
| Write budget | `GITHUB_WRITES` / `APP#<appId>` | Next send time, writes per 5-minute bucket | `reserveWrite`, `pushBackWrites` |

Items written before a later ADR may lack its fields. The adapter reads a missing lane state as `ready` and a missing lane count as 0 (ADR-0010).

## Atomic operations

Every guarantee the factory makes rests on these writes being all-or-nothing:

| Operation | Items in one write | Guarantees |
|---|---|---|
| `claim`, claimed | TRIGGER (absent) + TICKET (version) + RUN (absent) + QUEUE + IDLE delete | A Trigger is claimed once. A Ticket has one active Run. A Claimed Run is always queued (ADR-0016). |
| `claim`, coalesced | TRIGGER (absent) + TICKET (version) | The Trigger waits for the follow-up |
| `claimFollowUp` | TICKET (version) + RUN + QUEUE + IDLE delete | One follow-up carries every coalesced Trigger |
| `acquireSlot` | SLOT (absent) + COUNTER (`held < cap`) + REPO counter (`held < repoCap`) + QUEUE delete + RUN `slotAcquiredAt` | Never over the cap or a repo's share. Idempotent per Run (`held` on a repeat). |
| `releaseSlot` | QUEUE delete first, then SLOT delete (exists) + counters `ADD -1` | Frees only this Run's slot, once |
| `enqueue` | SLOT check (absent) + QUEUE put | Never queues a Run that holds a slot (ADR-0015) |
| `recordOutcome` | RUN, conditional on no outcome | The first outcome is kept forever |
| `release` | TICKET (`activeRunId` is this Run) + IDLE put | A Ticket has an idle record exactly when it has no Claim (ADR-0017) |
| `takeMergeTurn` | TURN (absent) + oldest eligible ENTRY check | At most one merge per repo in progress |
| `reserveWrite` | GITHUB_WRITES Put, conditional on its version | Distinct send times across all Lambdas |
| `advancePollFrom` | POLL, conditional on the new time being later | A slow poll can't undo a later one |

A write that loses a race with another transaction (`TransactionConflictException`, or a cancellation for a `TransactionConflict` with no failed condition) is retried in the adapter up to 8 times, with full jitter from 25 ms to at most 1 s (ADR-0015). A failed condition is never retried: the caller acts on it as an answer.

## S3 artifacts

```mermaid
flowchart LR
    subgraph runs ["runs/&lt;runId&gt;/ (expires after 30 days)"]
        start["start.json<br/>StartRequest: Task, branch, Triggers,<br/>head, Check recipe, model, Ticket,<br/>base, main, snapshot"]
        seed["seed.bundle<br/>delta since the snapshot's main"]
        state["runner.json<br/>microvmId, endpoint, job token,<br/>phase, jobId, check, report"]
        bundle["commits.bundle<br/>implement / rework output"]
        result["result.json<br/>commits | check | review | explore"]
    end
    subgraph snaps ["snapshots/ (expires after 7 days)"]
        code["code zip<br/>runner/image + repo.bundle"]
        latest["sf-runner-&lt;repo&gt;/latest.json<br/>last build: main SHA, definition hash,<br/>state, startedAt"]
    end
    core[Core] -- writes --> start & seed
    core -- reads --> result & bundle
    core -- writes --> code & latest
    runnerL[Runner Lambda] -- writes --> state & result
    runnerL -- reads --> start & seed & bundle
    vm[MicroVM] -- "presigned GET" --> seed
    vm -- "presigned PUT" --> bundle
```

| Who | Access |
|---|---|
| Core role | read/write `runs/*` and `snapshots/*` |
| Runner Lambda role | read and put `runs/*`. Signs the Runner's one-key URLs. |
| Snapshot build role | read `snapshots/*` |
| MicroVM execution roles | **none**. They reach only the two presigned URLs, through an S3 gateway endpoint whose policy admits only `runs/*`. |

A bundle's `location` is always one the factory built from the Run's ID, never a path the Runner chose. The artifact store rejects any location outside `runs/` or containing `..`.
