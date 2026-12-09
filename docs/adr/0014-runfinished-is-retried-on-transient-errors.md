# The Run workflow retries runFinished, briefly, on transient errors

In load test a3, a lane Verify Run ended `failed` because the Run workflow's RunFinished step threw `TypeError: fetch failed` from the installation lookup: a network error reaching GitHub. The step retried only on `GitHubWriteDeferred` and `GitHubRateLimitedError` (ADR-0011), so the workflow went to ReleaseFailedRun and the Run's finished work was thrown away (#31). ADR-0013 makes installation lookups rare, but every GitHub call can fail the same way.

Now RunFinished is retried on transient errors, a few times, before the Run fails.

## Which errors

Step Functions matches retries on error names, so transient errors get one name, `GitHubTransientError`, from the GitHub adapter, the way rate limits get `GitHubRateLimitedError`:

- **GitHub unreachable.** A request whose fetch fails (`fetch failed`, or `terminated` for a body cut off), times out, or carries a network error code (ECONNRESET, ETIMEDOUT, ECONNREFUSED, ENOTFOUND, EAI_AGAIN, undici's socket and timeout codes) on the error or its cause. This covers token requests and installation lookups (`InstallationTokens`) and every port step.
- **GitHub failing on its side.** Any 5xx answer. Like a rate limit, it is never a step's answer: a step that reads GitHub's refusals itself, such as the fast-forward, still throws.
- **git unable to reach GitHub.** A push or seed fetch whose output shows no DNS answer, no connection, a reset, a timeout, a cut-off transfer or a 5xx. A push that failed this way used to be taken as GitHub refusing it, which handed the Ticket to a human.

Lambda's own errors already have names: `Lambda.ServiceException`, `Lambda.AWSLambdaException`, `Lambda.SdkClientException`, `Lambda.ClientExecutionTimeoutException` and `Lambda.TooManyRequestsException`. CDK's default retry of the first four (6 tries, 2 s, doubling, not jittered) is turned off for RunFinished, so every error name there has exactly one retrier.

RunFinished retries all of these from 2 s, doubling, fully jittered, 3 times: about 7 s on average, at most 14 s. That is well inside the 5-minute heartbeat timeout, so the core doesn't heartbeat the Run as it does for the hour-long deferral. Anything else, including every logic error, matches no retrier and fails the Run at once, as before. A Run that still fails is retried as a new Run, then escalated (ADR-0012).

AWS SDK calls (S3, DynamoDB, EventBridge) are not classified: the SDK retries its own transient errors first. It doesn't retry DynamoDB transaction conflicts, so the Ledger adapter retries those itself (ADR-0015).

## Repeating runFinished

A repeat runs runFinished from the top. Each step is safe to repeat (`test/core/run-finished-repeat.test.ts` fails each GitHub call in turn, before and after it lands, and checks the repeat ends the Run as if nothing had failed):

- **Ledger writes** are idempotent or conditional. The Run's record keeps its first outcome, and each Handoff's ID derives from the Run, so it is claimed once.
- **The push** finds a commit already on the branch with its ls-remote. **The PR** is found, not opened again.
- **The merge** finds the commit already on main and counts it merged. To make that reachable, review now marks the merge turn it takes with its Run, before any GitHub call, and a repeat carries on in that turn. Before, a repeat found the turn held, counted the PR `merge-queued`, and the lane waited out the 10-minute merge-turn timeout, then ran a lane Verify on a merged PR.
- **A lane Verify's repeat** after its turn ended no longer counts as an ordinary Verify. Before, it raised a review Handoff for a PR it had just merged. It now redoes only what is left: a failure's rework Handoff, freeing the Run, and moving the lane on.

What a repeat can still leave behind:

- **A second check run, review or comment**, when the failure came after it was posted: Verify's check run (GitHub shows the newest per name, with the same conclusion), review's review, explore's findings comment, the human-merge comment, and an Escalation's comment (a refused push or fast-forward). ADR-0011 already accepts these for a rate limit after the first write.
- **A missing status comment**, never a second one: the "opened a draft PR" comment, if the failure came between opening the PR and commenting, and the "merged PR" comment, if it came between the fast-forward and the comment. The repeat finds the PR, or the commit on main, and moves on. GitHub shows both facts on the PR anyway.
- **A next Run that waits for the sweep.** If the failure came while starting the Handoff's Run, after this Run's outcome was recorded, the repeat finds the Handoff claimed and starts nothing. If its slot request was what failed, the Run is queued and starts as slots free up (ADR-0015). That Run holds its slot, so the sweep reclaims it after the heartbeat timeout and retries it (ADR-0012). Likewise, if the lane failed while starting the next PR's merge, the turn it took is freed by the sweep after the merge-turn timeout. If the lane had merged main into that PR without hearing back, the PR then leaves the lane for an ordinary Verify and review.

## Considered Options

- **Retry on `States.ALL`:** simplest, but it retries logic errors too (a malformed report, a bug), adding delay and repeated writes for nothing.
- **Classify in the core Lambda's handler:** it could rename any network error, wherever it came from. But only the adapter knows a GitHub 5xx from a refusal a step reads, and that a failed git push never reached GitHub.
- **Make every post idempotent with a marker:** look up an existing review or comment carrying the Run's ID before posting. It needs new GitHub reads in the port, the adapter, the fakes and the contract tests, on every Run's end, or the Run workflow passing the attempt number, which it deliberately doesn't (it carries only the Run's ID). Transient errors after the first write are rare, and their duplicates are noise, not wrong state.
