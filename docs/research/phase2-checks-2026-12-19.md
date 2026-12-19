# Phase 2 checks on the deployed stub stack (AIF-202, AIF-204)

Stack `SoftwareFactory` (`-c agent=load-stub`), us-west-2, profile `aws-study`, measured 2026-12-19. AIF-205 (load test) was not run: the owner ordered the stack destroyed.

## AIF-202: the Runner snapshot was built

The build did start and succeeded. The ledger holds no snapshot record because the build record is not in the ledger: it is `snapshots/<image>/latest.json` in the RunArtifacts bucket (`src/adapters/microvm/snapshots.ts`, `recordKey`).

| Item | Value |
|---|---|
| Image ARN | `arn:aws:lambda:us-west-2:050752643680:microvm-image:sf-runner-devops-king-max-sf-load-test-ae4c7e21` |
| Image state | `CREATED`, `latestActiveImageVersion` 1.0 |
| Version 1.0 | `SUCCESSFUL` / `ACTIVE`, main `e7193ed`, definition `424ac27535fa1c443bde86342a0303e6` |
| Build start | 08:10:55.5Z (`latest.json` `startedAt`; `snapshotTick` logged 08:10:53Z) |
| Build end | 08:15:37.8Z (version `updatedAt`) |
| Build duration | about 4 min 42 s |

A second `snapshotTick` at 08:20:30Z started no new build, as expected: main did not move, the definition is unchanged and the last build is under 30 minutes old (`snapshotRebuildDue`).

## AIF-204: Runner contract suite on real MicroVMs (partial)

Command: README "Runner on real Lambda MicroVMs", all variables from the stack (bucket, image ARN, version 1.0, `EXECUTION_ROLES`, egress connector, `MODEL_ARNS` and the egress firewall alert log group, from the Runner Lambda and stack resources).

- Run 1 failed 12/12 at `RunMicrovm` with `Logging cannot be enabled without providing executionRoleArn`. Cause: I had also set the optional `SF_RUNNER_CONTRACT_LOG_GROUP`. Nothing booted.
- Run 2, without it: **12 passed, 2 skipped, 0 failed**, 351 s. This covers the shared Runner contract, Verify, Postgres and Docker, the npm allow-list, direct-IP, forged-SNI and outside-DNS blocking, and the firewall alert-log check.
- The 2 skipped are the model-role checks (they are gated by `it.runIf(profileFor("implement"))`). `MODEL_ARNS` was set and held an `implement` entry, so the reason for the skip is not established. A verbose re-run to find it was cut off by the stop order. Those two checks (and the one output token they spend) have not run.
