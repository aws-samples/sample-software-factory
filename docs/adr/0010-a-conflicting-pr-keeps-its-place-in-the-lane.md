# A PR whose lane merge conflicts keeps its place in the lane, and the lane's Runs have their own cap

This amends ADR-0008. Under ADR-0008, a PR whose merge with `main` conflicted, or whose lane Verify failed, left the lane, went through rework, Verify and review, and rejoined at the back. Load test b2 (`docs/research/load-test-b2.md`) had four Tickets that all edit one file. Each time one merged, the next one's merge conflicted, and that PR rejoined behind another of the four and conflicted again. For k PRs that all conflict with each other, the last one paid k−1 rounds. Ticket #305 needed three rounds, 11 Runs against the cap of 10, and was escalated.

Now:

- **A PR in a lane round keeps its place.** When its merge conflicts or its lane Verify fails, its entry stays in the lane, marked **away**, while the rework the lane started runs, then Verify and review. The lane skips it meanwhile. When review passes again, the entry is ready again in its old place, so it comes before PRs that joined after it.
- **A PR that conflicts with an away PR waits for it.** If a PR's merge conflicts, and an older PR that is away changes any of the same files, the PR doesn't rework yet. Its entry is marked **waiting**, and the lane skips it until no older PR is away. Then the lane merges `main` in again. So PRs that conflict with each other rework one at a time, oldest first, each against a `main` that already holds the ones before it. Each one reworks once, not up to k−1 times. A conflicting PR that shares no file with any away PR reworks at once, as before.
- **The lane's Runs have their own cap.** The lane's Verify, and the rework, Verify and review of a lane round, count toward a lane Run count per Ticket, not the Ticket's Run count. The lane count has a cap of 15: three full rounds, plus two retries. A Ticket over it is escalated as before, and its PR leaves the lane. A review that asks for changes, or a Verify that fails after a lane round, counts toward the Ticket's cap as usual: those are about the PR's own work, not about other PRs.
- **An away PR that won't come back leaves the lane.** It leaves when its Ticket is escalated, or when review passes but the PR now needs a human merge. The sweep also drops an away PR that has been away over 10 minutes with no Run in flight for its Ticket (its rework Run failed, say). Either way the PRs waiting behind it move.

## Consequences

- In the simulation (`docs/research/lane-conflict-results.md`), no conflicting PR escalates. Each reworks at most once, against 1.3–2.1 times on average before, and the worst conflicting Ticket takes 7–9 Runs instead of 11–17. With one group of conflicting PRs per burst the last merge comes 8–18% sooner. With three groups of 4 it comes 13% later, because a group's PRs rework one after another instead of in parallel.
- Waiting is decided per file, from GitHub's compare of each PR against `main`: one read per PR. Two PRs that edit different parts of one file may wait when they needn't. That costs time, not Runs.
- A Ticket can now take more Runs in total than its cap, up to 10 of its own and 15 in the lane. The lane's cap is still a hard stop, so a PR can't loop.
- The Ledger keeps a lane entry's state and when it last changed on its item, and a second Run count on the Ticket item. Items written before this have neither: an entry with no state is ready, and a missing lane count is 0. So lanes and Tickets in flight when this is deployed carry on.
- A swept entry gives up its place. The sweep checks for Runs in flight only after 10 minutes away, but it can still, rarely, catch a Ticket between one Run ending and its Handoff starting. That PR then rejoins at the back when review passes, as under ADR-0008.

## Considered Options

- **Keep the place, without waiting:** simpler, but PRs that conflict with each other still rework in parallel against the same `main`, and all but one conflict again. In the simulation, with six PRs that edit one file, each reworked 1.6 times on average and the worst took 12 Runs, against 0.8 and 8 with waiting. It did finish three groups of 4 sooner, in 59 minutes against 71.
- **Don't count lane Runs at all:** a PR whose conflicts never converge, or whose lane Verify Run keeps failing, would loop forever. A cap on rounds alone wouldn't stop lane Verify retries.
- **Wait for any away PR, whatever files it changes:** serializes every conflict rework in a repo. With three groups of 4 in a burst, the last merge came 88 minutes after the first filing, against 71 per file.
