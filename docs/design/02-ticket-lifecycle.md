# 02 Ticket lifecycle

A Ticket moves through a chain of Runs. Each Run is one Task, and each Run's end raises the next Trigger, a Handoff. This document follows that chain. Doc 03 covers how one Run executes, and doc 04 covers what decides when it gets to.

## Intake: from GitHub activity to Triggers

Every minute, `poll` reads the Target repos' activity from the **Poll cursor** (ADR-0007), oldest first, claiming at most 200 new Triggers per poll. Only some events become Triggers:

| GitHub event | Trigger | Notes |
|---|---|---|
| Ticket opened with no Task label | `explore` | |
| Label `agent:explore` or `agent:implement` applied | that Task | Resets the Ticket's Run counts, which is how a collaborator brings an escalated Ticket back. A Ticket filed with a Task label already on it is started by the label's own event. |
| Comment on a factory PR (head branch `agent/<n>`) | `rework` for Ticket `n` | Carries the comment's text, cut to 8,000 characters. |
| Comment on a Ticket | none | Comments alone never start a Run. |

```mermaid
sequenceDiagram
    autonumber
    participant S as Scheduler (1 min)
    participant C as Core: poll
    participant L as Ledger
    participant G as GitHub

    S->>C: { action: "poll" }
    C->>L: pollFrom()
    L-->>C: cursor (or now − 5 min on first poll)
    C->>G: listActivity(since cursor), conditional on cached ETags
    G-->>C: events
    loop each event, oldest first, at most 200
        C->>C: toTrigger(event)
        C->>L: hasTrigger(id)?
        alt already seen
            C->>C: skip (polls overlap 5 min)
        else new
            C->>G: hasWriteAccess(repo, actor), once per repo and actor per poll
            alt no write access
                C->>C: drop (prompt-injection boundary)
            else
                C->>L: claim(trigger), atomic
                Note over C,L: claimed, so queued (ADR-0016),<br/>or coalesced, or duplicate
            end
        end
    end
    C->>L: advancePollFrom(now − 5 min, or first unhandled event)
    C->>C: restartHeldBack(): admit queued new work (ADR-0011)
    C-->>S: log poll-finished
```

The write-access check is the factory's prompt-injection boundary. Only people who can already push to the repo can make the factory act, and the check runs against GitHub's current permissions when a Trigger is first seen.

## The Task chain

```mermaid
flowchart TD
    start((Trigger)) --> explore
    start --> implement
    prc((PR comment)) --> rework

    explore["explore<br/>(agent, read-only)"] -- "next: implement<br/>Handoff carries findings" --> implement
    explore -- "next: escalate" --> esc1([escalated])

    implement["implement<br/>(agent, commits)"] --> push{"push bundle<br/>fast-forward only"}
    rework["rework<br/>(agent, commits)"] --> push

    push -- "accepted, first PR" --> opened["pr-opened<br/>draft PR + Ticket comment"]
    push -- "accepted, PR exists" --> updated[pr-updated]
    push -- "non-fast-forward" --> stale["stale<br/>bundle kept"]
    push -- "refused otherwise" --> esc2([push-refused, escalated])

    stale -- "Handoff with stale bundle" --> rework
    opened --> verify
    updated --> verify

    verify["Verify<br/>(no agent, Check recipe from main)"] -- "verify-failed<br/>Handoff with summary" --> rework
    verify -- verify-passed --> review

    review["review<br/>(agent, never commits)"] -- "changes-requested<br/>Handoff with findings" --> rework
    review -- pass --> gate{"Autonomous repo and<br/>no human-merge reason?"}

    gate -- no --> rfr(["ready-for-review<br/>PR out of draft, comment;<br/>a human merges"])
    gate -- yes --> lane[["merge lane<br/>(doc 04)"]]
    lane --> merged([merged: main fast-forwarded])
    lane -- "conflict or lane Verify failed<br/>(lane round)" --> rework
```

Every PR head gets a Verify before review sees it, and a review Handoff is raised only by a passing Verify of that exact head. No GitHub event can start a review.

### What each Task does

| Task | Agent | Model default | Input the core gives it | Leaves | The core then |
|---|---|---|---|---|---|
| explore | Claude Code | Sonnet | Ticket title and body | `report.json`: findings, `next: implement` or `escalate` and why | Comments the findings on the Ticket, then hands off to implement or escalates |
| implement | Claude Code | Opus | Ticket, explore's findings | A git bundle on `agent/<n>` | Pushes it fast-forward only, opens a draft PR if there is none, hands off to Verify |
| rework | Claude Code | Opus | Ticket, plus the reason: Verify's summary, review findings, a PR comment, the stale bundle, or `main`'s tip to merge in | A git bundle | Same as implement |
| Verify | none | none | The PR head and the Check recipe (`.factory/check.sh`), both read from `main` by the core | Exit status, observed from outside | Posts the `factory/verify` check run, hands off to review or rework |
| review | Claude Code | Sonnet | Ticket, PR head | `report.json`: `pass` or `changes-requested`, findings | Posts a PR review, hands off to rework or to the merge step |

Models per Task come from the registry (`src/config/target-repos.ts`), and each Task has its own application inference profile per model. Prompts are in `src/adapters/microvm/prompts.ts`. Repo guidance (`CLAUDE.md`, `AGENTS.md`) is read from `main` as seeded, never from the branch under work, so a PR can't steer its own review (doc 03).

### Branches and PRs

Each Ticket has one branch, `agent/<ticket>`, and at most one PR. Later Runs add commits to it. The factory never force-pushes or rewrites any branch:

- A Run's push is fast-forward only. If the branch moved while the Run worked, the Run is a **Stale Run**. Its bundle is kept, and a rework Run continues from the new tip with the stale work available to it.
- Bringing a branch up to date with `main` is always a merge (GitHub's merge API in the lane, or a rework Run's `git merge`), never a rebase.
- `main` only moves by a compare-and-swap fast-forward to a Verified commit (doc 04).

## Handoffs

A Handoff is a Trigger the core claims itself, inside the Run's end. No label is written, and no poll is needed (ADR-0002). Its ID derives from the Run that raised it, so a repeated `runFinished` can't raise it twice:

| Handoff | ID |
|---|---|
| explore → implement | `handoff:<runId>` |
| implement or rework → Verify | `<runId>:verify` |
| Verify passed → review | `<runId>:review` |
| Verify failed or changes requested → rework | `<runId>:rework` |
| Stale Run → rework | `stale-handoff:<runId>` |
| Lane: conflict → rework | `lane-conflict:<pr>:<head>:<mainTip>` |
| Lane: Verify of the merged result | `lane-verify:<pr>:<head>:<turnId>` |
| Lane: branch gained commits after review → Verify | `lane-moved:<pr>:<tip>` |
| Retry of a failed or lost Run | `retry:<runId>` |

## Claims and coalescing

A Ticket has at most one active Run. A Trigger that arrives while a Run is active, such as a PR comment during a rework, is **coalesced**: the Ledger stores it against the Ticket. When the active Run ends, the core claims one follow-up Run that carries every coalesced Trigger, and its Task is the latest Trigger's. Coalesced Triggers go before the ended Run's own Handoff, which is coalesced behind the follow-up, because they are newer intent.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Active: claim(trigger)<br/>(Run created and queued)
    Active --> Active: claim(other trigger)<br/>coalesced
    Active --> Idle: release(run)<br/>no coalesced Triggers
    Active --> Active: release(run), then claimFollowUp<br/>or claim(Handoff or retry)
    Idle --> Idle: claim(seen trigger)<br/>duplicate
```

## Ends of the line

A Ticket leaves the factory's hands in one of these ways:

| End | How |
|---|---|
| **Merged** | The factory fast-forwarded `main` to the Verified, reviewed commit and commented on the Ticket. GitHub marks the PR merged. |
| **Ready for review** | Review passed, but the repo isn't Autonomous, or the PR has a human-merge reason (doc 06). The PR leaves draft, gets the `factory:needs-human-merge` label when a reason applies, and the Ticket gets a comment. |
| **Escalated** | The Ticket is labelled `ready-for-human` with one comment saying why: explore said so, the Run cap (10) or lane Run cap (15) was reached, a Run failed 3 times in a row, or GitHub refused a push or fast-forward. A Task label brings it back with fresh counts. |

## Run outcomes

Every Run's Ledger record ends with exactly one outcome, set once (`RunOutcome` in `ports.ts`):

| Outcome | Meaning |
|---|---|
| `pr-opened` / `pr-updated` | implement or rework pushed, and the PR was opened or updated |
| `stale` | The push was rejected because the branch moved. The bundle is kept. |
| `push-refused` | GitHub refused the push for another reason. Escalated, bundle kept. |
| `verify-passed` / `verify-failed` | Verify's result |
| `changes-requested` | Review asked for changes |
| `handed-off` | Explore handed off to implement |
| `merge-queued` | Review passed, and the PR waits in its merge lane |
| `merged` | `main` was fast-forwarded to the PR's Verified head |
| `base-moved` | `main` moved before the fast-forward (the lane retries the merge) |
| `ready-for-review` | Waits for a human merge |
| `merge-refused` | GitHub refused the fast-forward for another reason. Escalated. |
| `escalated` | Handed to a human instead of starting, or after the Run |
| `failed` | The Run or its workflow step failed or timed out. Nothing was written. Retried (doc 07). |
| `heartbeat-lost` | The sweep reclaimed the Run after missed heartbeats. Retried. |
