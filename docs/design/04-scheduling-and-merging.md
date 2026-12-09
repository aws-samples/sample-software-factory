# 04 Scheduling and merging

The orchestrator is the core plus the Ledger. It schedules three scarce resources:

| Resource | Limit | Mechanism |
|---|---|---|
| Concurrent Runners | 10 slots globally (`maxConcurrentRuns`), and each repo at most `ceil(concurrencyShare × cap)` | `acquireSlot`, one atomic write (ADR-0016) |
| GitHub writes | 1 per second, 450 an hour per App | Paced writer and admission (ADR-0011) |
| Work per Ticket | 10 Runs, 15 lane Runs, 2 retries | Counts on the Ticket item, then Escalation (ADR-0010, ADR-0012) |

`main` per repo is a fourth resource, and the merge lane orders it (ADR-0008).

## A Run's states in the Ledger

```mermaid
stateDiagram-v2
    [*] --> Queued: claim / claimFollowUp<br/>(RUN + QUEUE items in the Claim's transaction)
    Queued --> Running: acquireSlot → acquired<br/>(SLOT item put, QUEUE item deleted, counters +1)
    Queued --> Queued: acquireSlot → queued (all slots taken)<br/>or over-share (repo at its share)<br/>or held back by admission
    Queued --> Ended: escalated by startQueued<br/>(over a cap or out of retries)
    Running --> Running: heartbeat (every 30 s)
    Running --> Ended: recordOutcome, then release Claim,<br/>claim next Runs, then releaseSlot
    Running --> Ended: sweep: heartbeat-lost
    Ended --> [*]
```

Since ADR-0016, a Claimed Run is always queued, holding a slot, or ended. The Claim and the queue entry are written in one transaction, and the slot and the dequeue in another. A core that crashes anywhere leaves the Run where `listQueued` or `listRunning` finds it.

## Handing out slots: `startQueued`

Slots are handed out when a Run ends (`freeClaimAndSlot`), at the end of every poll, and on every sweep. The last two cover a factory where nothing is running, so no Run's end would start the queue.

```mermaid
flowchart TD
    start([startQueued]) --> list["listQueued()"]
    list --> order["sort by stage order,<br/>then oldest queued first"]
    order --> next{next queued Run}
    next -- none left --> stop([done])
    next --> esc{"over Run cap<br/>or out of retries?"}
    esc -- yes --> escalate["Escalation:<br/>record, label, comment,<br/>then dequeue"] --> next
    esc -- no --> newwork{"new work?<br/>(explore / implement,<br/>not a retry)"}
    newwork -- yes --> admit{"used last hour + reserved<br/>+ 10 ≤ hourly budget?"}
    admit -- no --> hold["stay queued<br/>(held back)"] --> next
    admit -- yes --> slot
    newwork -- no --> slot["acquireSlot(cap, repoCap)"]
    slot -- acquired --> startR["startRunner"] --> next
    slot -- over-share --> next
    slot -- queued --> stop
```

### Stage order (ADR-0009)

A freed slot goes to the queued Run furthest along its Ticket, so Tickets already under way finish before new ones start:

| Rank | Stage |
|---|---|
| 1 | the merge lane's Verify (it holds its repo's turn) |
| 2 | review |
| 3 | a Ticket's own Verify |
| 4 | rework |
| 5 | explore and implement |

Within a rank, the oldest queued Run goes first. The **starved-queue alarm** fires when a queued explore or implement has waited over 60 minutes.

## The write budget and admission (ADR-0011)

Every GitHub write the core makes goes through `pacedGitHub` (`src/adapters/github-app/paced-github.ts`). Reads pass straight through.

```mermaid
sequenceDiagram
    participant Core as Core (any Lambda)
    participant P as Paced writer
    participant L as Ledger: GITHUB_WRITES/APP#id
    participant G as GitHub

    Core->>P: write step (push, PR, comment, check run, ...)
    P->>L: reserveWrite(now, spacing 1 s, maxWait, budget?)<br/>consistent read + conditional Put on version
    alt reserved
        L-->>P: sendAt
        P->>P: sleep until sendAt (≤ 20 s or ≤ 2 min)
        P->>G: send
        alt 429 / 403 rate limit
            G-->>P: retry-after
            P->>L: pushBackWrites(until), so every writer waits
            P-->>Core: GitHubRateLimitedError (or resend, twice at most)
        else ok
            G-->>P: result
            P-->>Core: result
        end
    else refused (backlog or hourly-budget)
        L-->>P: retryAt
        P-->>Core: GitHubWriteDeferred
        Note over Core: first write of runFinished only:<br/>heartbeat the Run, then rethrow,<br/>and the workflow retries for about 1 h
    end
```

- **Deferrable writes.** Only the first write of a `runFinished` can be deferred. Nothing has been written or recorded before it, so the workflow can repeat `runFinished` from the top. It defers when the wait would be over 20 s, when the hour has no room, or when GitHub pushed back.
- **Writes that must go.** Every other write waits up to 2 minutes and ignores the hourly budget. Admission keeps these writes under it.
- **Admission.** A new Ticket's first Run starts only if *writes in the last 60 minutes + what every Ticket under way still needs to merge + 10 ≤ budget*. What a Ticket still needs is `WRITES_TO_MERGE` in `src/core/write-budget.ts`: implement 10, explore 11, rework 8, Verify 7, review 6, lane Verify 4, and a PR waiting in a lane 5. Later stages are never held back.

The Ledger item keeps the next free send time and twelve 5-minute buckets of writes, so the hour can be counted without scanning anything.

## The merge lane (ADR-0008, ADR-0010)

When review passes on an Autonomous repo and the PR needs no human merge, the PR joins its repo's merge lane. The lane is a FIFO in the Ledger, and one PR per repo holds the **turn**.

```mermaid
sequenceDiagram
    autonumber
    participant Rv as review runFinished
    participant L as Ledger (LANE#repo)
    participant G as GitHub
    participant V as lane Verify Run

    Rv->>L: enqueueMerge(pr, head): at the back, or in its old place
    Rv->>L: takeMergeTurn(repo)
    alt turn is this PR's (lane was free)
        Rv->>L: setMergeTurnRun(review runId)
        Rv->>G: compareCommits(main, head)
        alt head sits on main's tip (fast path)
            Rv->>G: markPullRequestReady, then fastForwardBranch(main, head), a CAS
            Rv->>L: endMergeTurn(leave): outcome merged
        else head on main's tip, but a required independent check is pending (ADR-0019)
            Rv-->>Rv: keep the turn: outcome checks-pending
        else main moved
            Rv->>L: endMergeTurn(stay): outcome merge-queued
        end
    else another PR is first, or the turn is held
        Rv-->>Rv: outcome merge-queued
    end
    Rv->>Rv: advanceLane(repo)

    Note over L,G: advanceLane: the oldest eligible entry takes the turn
    L->>G: findPullRequest: still open? compare: already on main?
    L->>G: mergeBaseIntoBranch(agent/n, main): a merge commit, no rewrite
    alt merged cleanly
        L->>V: claim lane-verify Trigger, setMergeTurnRun, startRun
        V-->>L: Verify passed: fastForwardBranch(main, merge commit), endMergeTurn(leave)
        V-->>L: Verify failed: endMergeTurn(away), rework Handoff (lane round)
    else conflict, and an older away PR touches the same files
        L->>L: endMergeTurn(waiting)
    else conflict
        L->>L: endMergeTurn(away), claim lane-conflict rework
    else branch gained commits after review
        L->>L: endMergeTurn(leave), claim lane-moved Verify
    end
```

### Lane entry states

```mermaid
stateDiagram-v2
    [*] --> ready: enqueueMerge (review passed)
    ready --> turn: takeMergeTurn (oldest eligible)
    waiting --> turn: no older entry away
    state turn {
        [*] --> merging: merge main in
        merging --> verifying: clean merge, lane Verify
        verifying --> checking: Verify passed, independent check pending<br/>(ADR-0019, no Run, the sweep looks again)
    }
    turn --> ready: stay<br/>(main moved during Verify, or crash recovery)
    turn --> away: conflict, or lane Verify failed<br/>(rework, then Verify and review)
    turn --> waiting: conflict that overlaps an older away PR
    turn --> [*]: leave<br/>(merged, closed, already on main,<br/>branch moved, coalesced, over cap,<br/>independent check failed or timed out)
    away --> ready: review passes again<br/>(enqueueMerge keeps its place)
    away --> [*]: escalated, needs a human merge now,<br/>or swept (away over 10 min, no Run in flight)
```

The rules that keep the lane correct:

- **`main` becomes exactly what Verify tested.** The fast-forward is GitHub's atomic compare-and-swap on the ref. If `main` moved after the comparison, it is rejected, and the PR keeps its place and has `main` merged in again.
- **No second review.** The lane's Verify tests the reviewed change on today's `main`. Merging `main` in adds only commits that already passed review and Verify on their own.
- **The factory never merges commits review didn't see.** A branch that gained commits after review leaves the lane for an ordinary Verify and review.
- **PRs that conflict with each other rework one at a time** (`waiting`), oldest first. Each one reworks against a `main` that already holds the ones before it, so each reworks once, not up to k−1 times.
- **Lane Runs count separately.** The lane's Verify, and the rework, Verify and review of a lane round, count toward a lane Run count with a cap of 15, not toward the Ticket's 10.
- **The sweep keeps lanes moving.** It frees a turn whose Run already has an outcome, or that got no Run within 10 minutes, keeping the PR first in line. It drops PRs that have been away too long, and restarts idle lanes with entries waiting.
- **On a repo with required independent checks, the commit must pass them before `main` moves (ADR-0019).** The gate is in the fast-forward step, so it covers the fast path and the lane's Verify alike, always on the commit `main` would become. A pending check keeps the turn, marked with the Run that found it pending (outcome `checks-pending`), and that Run frees its slot. The sweep's repair then looks again, starting no Run: it merges once the check passes, keeps the PR first in line if `main` moved, and drops a PR that was closed. A failed check, or one that hasn't passed within the repo's timeout (30 minutes by default), escalates the Ticket (outcome `checks-failed`), and the PR leaves the lane. Each look is one read per required check, and the sweep reads the PR as well.

Throughput is one merge per repo per lane Verify, about 20 an hour at today's Verify times. On a repo with required independent checks it is one per lane Verify or check, whichever takes longer, plus up to one sweep interval (5 minutes) when the check ends after Verify. Batching several PRs into one Verify is the next lever if a repo needs more (ADR-0008).
