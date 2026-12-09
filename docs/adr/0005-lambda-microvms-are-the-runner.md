# Lambda MicroVMs are the factory's single Runner, with egress through a NAT gateway

The Runner spike (#2) passed the gate set in `docs/research/aws-service-fit.md` §6, so the factory adopts Lambda MicroVMs as its only Runner implementation. The spike ran on the reference repo (`cohort-005-project`, `live-run-through`) in us-west-2 on 2026-12-02.

- **Snapshot:** a per-repo snapshot built from a `Dockerfile` holds the checkout, `npm ci`, a seeded database, Claude Code, agent-browser with Chrome, dockerd, and Postgres. It builds in about 5 minutes and uses 5.6 GB of a 63 GB disk.
- **Docker and Postgres:** both run inside a MicroVM restored from the snapshot.
- **Checks:** the repo's fast local checks pass there.
- **Start-up:** about 3 s from `RunMicrovm` to the first command.
- **Cost:** about $0.15–0.18 of compute per 30-minute Run.

The full results are in `spike/runner-microvm/README.md`.

The decision comes with these conditions:

1. **Egress goes through a VPC Network Connector in private subnets behind a NAT gateway, not through service-managed Elastic IPs.** In the spike, the Elastic IP connector rejected most outbound SYNs even though its security group allowed them. Raise this with the Lambda team before relying on that mode. The egress security group limits port 53 to the VPC resolver. Route 53 Resolver DNS Firewall holds the domain allow-list. Its ALLOW rule trusts an allowed name's CNAME chain (`TRUST_REDIRECTION_DOMAIN`). Without that, the catch-all BLOCK rule NXDOMAINs the redirect target, as it did for the bucket's `s3-r-w.<region>.amazonaws.com` CNAME on 2026-12-03. Those chains belong to npm, Bedrock and S3, not to anything the agent controls. An egress proxy or Network Firewall must also block direct-IP traffic, because the spike showed that DNS Firewall alone is bypassed by `dig @8.8.8.8` and direct-IP HTTPS.
2. **The image build warms the repo's checks in the `/validate` hook.** The first `npm run check` after restore took 58 s cold and 4.7 s warmed, because the snapshot loads lazily on first touch.
3. **Production images use a snapshot-safe OpenSSL**: the AL2023 container base, or `openssl-snapsafe-libs`. The spike's Debian base shares the initial randomness state of pre-snapshot processes across MicroVMs.
4. **The execution role is treated as agent-readable.** IMDSv2 inside the VM hands out its credentials, so it gets nothing beyond what the agent may use.
5. **The launch rate is a budget the resource manager schedules, at the default 5 per second.** The memory quota increase (2,048 to 4,096 GB for x86_64) was approved automatically within a second. The `RunMicrovm` rate increase (5 to 20 per second) went to a support case on 2026-12-02 and is not expected to be approved. That doesn't block the decision. Five launches a second is 300 Runs a minute, far above the factory's needs, and memory limits concurrency first (about 1,000 MicroVMs at a 4 GB baseline). Revisit the rate if the admission controller ever queues Runs on it, and treat rate increases as taking days or not happening.

The image is x86_64, because agent-browser's Chrome for Testing has no linux-arm64 build.

## Consequences

- One Runner adapter (start, exec, fetch commits, suspend, terminate) targets the Lambda MicroVMs API. Exec is a job API inside the VM, behind the MicroVM endpoint's JWE tokens, scoped to its port.
- Each egress VPC pays for an always-on NAT gateway and a proxy or Network Firewall.
- Every Run stays under 8 hours, including suspended time, as the research doc already assumed.

## Considered Options

- **Service-managed Elastic IPs on the connector (no NAT):** cheaper and simpler, but broken in the spike. Revisit if the Lambda team explains the rejected SYNs.
- **AgentCore Runtime microVMs:** can't run Docker (research doc §6).
- **Nitro Sandboxes on EKS:** the best per-sandbox egress control and no lifetime cap, but we would operate the cluster. It stays the fallback behind the Runner interface.

## As built (#12)

- **Outcomes are observed from outside.** The Run workflow polls agentd (the in-VM exec server) through the MicroVM endpoint and waits for no task token. Verify's result is the Check recipe's exit status as agentd reports it. Agentd runs as root and requires a per-Run job token on every request; the token arrives in `runHookPayload` through the `/run` hook before any job runs, and lives only in agentd's memory and the Run's artifacts. Jobs run as an unprivileged user, in the `docker` group for agent Tasks and not for Verify, so the code under test can't take over agentd and forge its own exit status. Docker in Verify would need root-equivalent access, so the Check recipe gets no Docker until we decide otherwise. (Superseded by #15, below: Verify gets Docker.)
- **Seeds and bundles travel through presigned S3 URLs for one key each**, minted by the runner Lambda: a GET for the seed at start, and a PUT for the bundle once the work is done, each living 10 minutes. The execution roles have no S3 access.
- **Time bounds:** a 5-minute boot timeout for the Runner to report ready, then a 2-hour Run budget, both enforced by the workflow's check step, which terminates the MicroVM; a 2.5-hour MicroVM maximum duration, and a 3-hour workflow timeout.
- **Logs.** The MicroVMs' own logs and the factory's copy of each agentd job's stdout and stderr (written by the runner Lambda, with its own role, presigned URL queries redacted) go to the Runner log group from #14. Nothing alarms on it, and the execution roles may write logs nowhere else. DNS Firewall's query logs feed the blocked-egress alarm.
- **Accepted residual risks.** On 2026-12-03 the human accepted, until the issues named here close: Verify without Docker (closed by #15, below); direct-IP egress until #13; snapshot image builds on Lambda's default egress, outside the DNS Firewall; the per-Run job token in `runHookPayload` (so possibly in CloudTrail) and in the Run's `runner.json`; and the DNS Firewall association's `mutationProtection: DISABLED`.

## As built (#13)

- **Direct-IP egress is closed.** Agent Runs' internet traffic goes through AWS Network Firewall, which passes only the npm registry, matched on TLS SNI and on the resolved IP, and Bedrock goes through an interface endpoint (ADR-0006). This ends the "direct-IP egress until #13" residual risk above. The other residual risks still stand.
- **Agent Tasks run Claude Code.** It runs in bare mode, pinned to the Task's application inference profile for the Run's model, bounded by a per-Task turn limit and timeout inside the Run budget, and steered only by repo guidance read from the seeded base branch (`runner/image/agent.sh`).

## As built (#15)

- **Verify gets Docker, in the same MicroVM.** Every job, Verify's Check recipe included, runs as the unprivileged `factory` user in the `docker` group. This ends the "Verify without Docker" residual risk above.
- **Rootless Docker isn't possible in a MicroVM.** On 2026-12-05, a probe on a real MicroVM found that Lambda starts every process, PID 1 included, with `no_new_privs`. The kernel then ignores `newuidmap`'s file capabilities, so an unprivileged user can map only its own UID, and rootlesskit can't start. The MicroVMs API has no setting that changes this: `additionalOsCapabilities: ["ALL"]` adds capabilities but leaves `no_new_privs` set. AWS documents Docker in MicroVMs only as root.
- **A separate Verify machine was rejected.** On CodeBuild, or on an EC2 or ECS-on-EC2 instance, whoever runs the Docker daemon is root on the machine that reports the result. That gives no stronger guarantee than the MicroVM, at the cost of a second runner. A disposable Docker host beside an unprivileged Verify MicroVM would keep the result unforgeable, but it isn't worth its cost, because of the next point.
- **Verify's result is trusted only as far as the PR's own test scripts.** The Check recipe comes from the base branch, but it runs the PR's `package.json` scripts and tests, so a PR could already make Verify pass without Docker. With Docker, code under test can also take over the VM, agentd included, and report any result. What stands between a PR and `main` is the review Run and the merge decision: a human merge on non-Autonomous repos, and on Autonomous ones, the human-merge rule for PRs that change what the checks run (#18). The Verify contract test still shows that naive forgeries, such as writing a result file or calling agentd without the job token, fail.
- **Accepted on 2026-12-06** by the human, alongside the residual risks above. Docker access in Verify doesn't widen what Verify's role or token reach: Verify's execution role has no Bedrock or S3 access, its job token is for one disposable VM, and its egress is the same allow-list.
- **Container images can't be pulled.** The Runner's egress reaches only the npm registry, so a Check recipe can use only images built in the VM. Recipes that pull images, such as testcontainers, need a registry on the allow-list, for example an ECR pull-through cache behind a VPC endpoint. That is future work.

## As built (#23)

- **A check runs the short phases back to back.** Phase A's load tests showed that a stub Run spent 120 of its 128 s, and a Verify 90 of its 96 s, in the workflow's 30-second wait. Each phase change (boot, prepare, work, deliver or report) waited for the next check, though the jobs took a second or two each. Now a check stays up to 20 s (`CHECK_SETTLE_SECONDS`) to watch the Runner boot and each job that check started itself, looking every second. A job that was already running when the check began, such as a long agent Run or Check recipe, is looked at once, as before. So a long Run keeps the runner Lambda busy for no longer than it did.
- **The workflow doesn't change.** It still waits 30 s between checks and records a heartbeat on each. In-flight executions pick up the new check with the next Lambda deploy, because the Runner's state in `runner.json` is the same.
- **Outcomes are still observed from outside.** Nothing in the VM can wake the workflow.

### Considered options

- **A task token the Runner hands back when it finishes:** the end of a Run would be seen at once, but something in the VM would hold the token and could conclude the Run. That is what the "observed from outside" rule (#3, finding 5) forbids.
- **A shorter wait (5–10 s):** about three to six times the state transitions and heartbeats for every Run of any length, to save the same seconds on the short phases. The end of a long job is still seen up to 30 s late, 15 s on average. That is the next lever if it matters.
