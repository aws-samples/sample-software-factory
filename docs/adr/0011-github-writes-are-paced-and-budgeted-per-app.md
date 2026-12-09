# GitHub writes are paced through the Ledger, and new Tickets are admitted against an hourly write budget

GitHub documents secondary limits per App of "no more than 80 content-generating requests per minute and no more than 500 ... per hour", asks integrations to send mutations "at least one second" apart, and warns that one that keeps going while rate-limited "may result in the banning of your integration". Each core Lambda wrote to GitHub on its own. Load test a3 (`docs/research/load-test-a3.md`) peaked at 78 writes a minute at cap 10, just under 80, because Runs had become about 8 times shorter (#23). The simulation puts a3's burst at 85 a minute per wall-clock minute (93 in the worst 60 seconds), and 116 at cap 20 (`docs/research/write-budget-results.md`). A merged Ticket costs about 10 writes, so at 500 an hour the factory tops out at about 50 Tickets an hour per App (#24).

Now every GitHub write goes through a **paced writer**, and new Tickets wait at **admission** while the hour's **write budget** can't carry them.

## The paced writer

`pacedGitHub` (`src/adapters/github-app/paced-github.ts`) wraps the GitHub port in the core Lambda, per invocation. Every port step with a write permission (push, PR, comment, label, check run, review, fast-forward, merge, mark ready) first reserves a send time; reads pass straight through. The core and the port are unchanged.

- **One Ledger item per App identity**, `GITHUB_WRITES / APP#<appId>`, holds the next free send time and the writes per 5-minute bucket over the last hour. A reservation is a consistent read and one Put conditional on the item's version, so concurrent Lambdas get distinct send times. It is a reservation, not a lock: a Lambda that crashes holds nothing.
- **Writes go out 1 s apart**, so at most 60 a minute, under GitHub's 80.
- **Writes that can wait stay under the hourly budget**, 450 by default (GitHub's 500, less headroom). The core's `-c githubHourlyWriteBudget=N` sets it, for admission and pacer alike.
- **GitHub pushing back stops everyone.** A 429, or a 403 with `retry-after`, `x-ratelimit-remaining: 0` or "rate limit" in its message, is thrown by the adapter as a `GitHubRateLimitedError`, never taken as a step's answer (a refused fast-forward used to be one). Whichever Lambda sees it moves the shared next send time out to when GitHub says (`retry-after`, else the primary limit's reset, else a minute), so every Lambda waits. A read that is rate-limited pushes writes back too.

**Waits are short or not taken.** A Lambda is billed while it sleeps and times out at 5 minutes.

- **The first write of a runFinished is deferrable.** Each Task's end makes its first GitHub write before any Ledger change: implement and rework push first, Verify posts its check run, review its review, explore its comment. Nothing has been written or recorded before it, so runFinished is safe to repeat from the top. If that write would wait over 20 s, or the hourly budget has no room, or GitHub rate-limits it, it throws `GitHubWriteDeferred`. The core Lambda then heartbeats the Run, so the sweep doesn't reclaim it while it waits, and rethrows. The Run workflow's RunFinished step retries on `GitHubWriteDeferred` and `GitHubRateLimitedError`: from 20 s, 1.5 times longer each time, at most 60 s, fully jittered, up to 100 tries (about an hour). After that the Run fails as any other would. The Runner was already terminated, and its results stay in S3, so a repeat only reads them again.
- **Every other write waits its turn**, up to 2 minutes: the rest of a runFinished, whose earlier writes a repeat would make again, and every write a poll, sweep or runFailed makes. Each of those follows a Ledger change it can't take back: an Escalation's label and comment come after the Run is recorded and released, and a Verify Run's start writes after it took its slot. These writes ignore the hourly budget, which admission keeps them under. If GitHub rate-limits one, the writer waits out the pushback and sends it again, twice at most. Past those limits it throws, and its caller fails as it would on any GitHub error.

## Admission

The core decides admission, through the Ledger port: `writeBudget()` reads the same item. A new Ticket's first Run (explore or implement, which ADR-0009 ranks last) always joins the queue. `startQueued` starts it only if

    writes in the last 60 minutes + writes the Tickets under way still need + its own 10  ≤  the hourly budget

The Tickets under way are those with a Run running or queued, a Handoff about to be claimed, or a PR in a merge lane. What each still needs, counting its current Run's own writes, is `WRITES_TO_MERGE` in `src/core/write-budget.ts`: implement 10 (push, PR, comment; then a check run, a review, and the lane's merge, check run, mark-ready, fast-forward and comment), explore 11, rework 8, Verify 7, review 6, the lane's Verify 4, and a PR waiting in a lane 5. These add up to a3's measured 10.0 writes per Ticket, and b2's 10.5.

Later stages always start: the lane's Verify, review, Verify and rework. Their writes are what turn writes already spent into merges, and they are already counted. Polls and sweeps also call `startQueued`, since a factory whose Runs have all ended has no Run end to start the queue. Each poll and sweep logs a `write-budget` entry: the budget, the last hour's writes, what is reserved, whether new work is admitted, and how many new Runs wait.

**Why this threshold.** It reserves exactly what admitted Tickets need, so writes that can't wait never find the budget spent. In the simulation, with this rule, no load deferred a single write, and the hour never went over 449. Looking ahead for writes that will have slid out of the hour admits more in steady overload: 5 minutes ahead finished 3 hours of 60 Tickets an hour in 254 minutes instead of 267. But in a burst, the Tickets admitted early write before the old writes slide out: a3's burst then deferred 225 writes and went to 483 in an hour. The rule counts the hour as it stands now.

## Observability

- The pacer logs `write-paced` (a write that waited, and how long), `write-deferred` (with why and until when) and `write-pushback` (GitHub's status and until when).
- The **deferred-writes alarm** fires when a write was deferred in each of three 5-minute periods running: 15 minutes of finished Runs waiting to write, because the budget is spent or GitHub keeps pushing back. A burst's short deferrals don't fire it.

## Consequences

From the simulation (`docs/research/write-budget-results.md`, 3 seeds):

- **Per minute:** a3's burst peaks at 60 writes in any 60 s, against 93 unpaced, and the same burst at cap 20 at 60 against 147. Pacing alone costs a3's burst 25% in makespan (37 to 46 minutes) and cap 20's 33%, and real-agent loads 2–3%. A write waits 1–4 s on average, at most 19 s at cap 20, just under the 20 s that defers it.
- **Per hour:** with the 450 budget, no load goes over 449 writes in any 60 minutes. The cost is the budget's own: a3's 100 Tickets (about 1,000 writes) take 125 minutes instead of 37, which is about as fast as 450 an hour allows. Three hours of 60 Tickets an hour at cap 20 take 267 minutes instead of 193, and filed-to-merged p50 goes from 11 minutes to 40. New Tickets wait in the queue, before any Runner starts: p90 79–94 minutes in the bursts.
- **The budget may be too careful.** a3 made about 1,000 writes in 55 minutes, about twice GitHub's documented 500 an hour, and GitHub never pushed back. Which writes count, and over what window, isn't published. The budget is configurable; a load test with it raised, watching `write-pushback`, would show where GitHub's limit really is. Pushback is shared, so the first 403 stops every writer. Load test a4 (#29, `docs/research/load-test-a4.md`) ran with the budget at 3,000: 1,998 writes in the heaviest hour, at the pacer's 60 a minute, drew no 403, 429 or `retry-after`. So GitHub's real ceiling is at least about 2,000 an hour for this App, and 450 is about 4 times too careful. The default stays at 450 by the owner's choice (2026-12-09): GitHub warns it may ban an integration that keeps going while rate-limited, and the limit it enforces is undocumented and could change without notice. A factory that needs more can raise `-c githubHourlyWriteBudget` deliberately.
- The starved-queue alarm (ADR-0009) fires in bursts the budget holds back for over an hour, as the 60-minute waits above show. That is true: the factory is behind.
- Each write costs a consistent read and a conditional Put on one item, about 10 ms, and a retry when two Lambdas race. At 1 write a second the item is far below DynamoDB's per-item limits.
- A runFinished that fails after its first write, from a rate limit that outlasts two resends, is retried by the workflow too. That repeat can post a second comment, check run or review; the push, fast-forward, lane merge and every Ledger write are idempotent or conditional. That is better than the failed Run it caused before, which dropped the Run's Handoff. ADR-0014 adds a short retry on transient errors and lists what a repeat can still leave behind.
- The Ledger port gained `enqueue`, `writeBudget`, `reserveWrite` and `pushBackWrites`, held to the shared contract on the fake and DynamoDB.

## Considered Options

- **One SQS FIFO queue per App, drained by a single paced consumer:** strict order and durability. But five write steps return what the core acts on at once: the PR number, the push's and fast-forward's compare-and-swap, the lane merge's result, and the mark-ready GraphQL node. Each would become an asynchronous callback, a redesign of `runFinished`, and the consumer would still need a pacer. It suits fire-and-forget writes (comments, labels, check runs, reviews), and is where to go if writes become asynchronous for other reasons.
- **Sleep for any wait in the Lambda:** simplest, but a spent hourly budget means waits of tens of minutes, past the Lambda's timeout, billed meanwhile.
- **Defer any write, wherever it is:** safe only where the caller can repeat from the top. A poll that deferred an Escalation's comment would lose it (the next poll skips the Trigger it already recorded), and a sweep that deferred a Verify Run's start would strand the Run holding its slot.
- **Two clock-hour counters (a sliding-window estimate):** one counter fewer, but it assumes last hour's writes were spread evenly. Bursts aren't, and in the simulation the hour went to 511.
- **A fixed reserve instead of what the Tickets under way need:** simpler, but a burst holds far more Tickets in merge lanes than slots, so any reserve small enough not to waste the budget in steady state runs out in a burst.
