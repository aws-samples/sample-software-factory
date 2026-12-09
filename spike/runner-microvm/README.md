# Runner spike: Lambda MicroVMs on the reference repo (#2)

Throwaway code that answers the gate in `docs/research/aws-service-fit.md` §6. The results feed an ADR in `docs/adr/`. ADR-0005 cites these results, so this directory stays as the record. The `RunnerSpike` CDK stack was removed from the app on 2026-12-03, so `infra/runner-spike-stack.ts` and the deploy command below are only in git history (commit 0829be8 and earlier). If it is still deployed, destroy it with CloudFormation.

## Pieces

- `infra/runner-spike-stack.ts` (CDK stack `RunnerSpike`): the artifact bucket, the build and execution roles, and the egress VPC. The VPC has public subnets only, a VPC egress Network Connector with service-managed Elastic IPs, and a security group that allows only 443 out plus DNS to the VPC resolver. It also has a DNS Firewall allow-list and Resolver query logs.
- `image/`: the per-repo snapshot. Its `Dockerfile` bakes in the checkout (from a git bundle), `npm ci`, the migrated and seeded DB, Claude Code, agent-browser with Chrome, dockerd, and Postgres. `start.sh` starts and warms dockerd and Postgres. `agentd.mjs` is the in-VM exec server on port 8080, with lifecycle hooks on 9000.
- `spike.mjs` drives everything through the AWS CLI. Every measurement is appended to `results/measurements.jsonl`.

## Runbook

```bash
# 1. A human deploys the stack (never the agent):
npx cdk deploy RunnerSpike --profile <your profile>

export SPIKE_PROFILE=<your profile> SPIKE_REGION=us-west-2
S=spike/runner-microvm/spike.mjs
node $S package                      # prints the s3:// URI
node $S image s3://…/artifacts/….zip # build the snapshot (x86_64, 4 GB baseline)
node $S run                          # internet egress; prints the MicroVM ID and start timings
node $S probe mvm-…                  # Docker, Postgres, disk, npm run check, credentials
node $S suspend mvm-… ; node $S resume mvm-…
node $S terminate mvm-…
node $S latency 5                    # 5 sequential start→first-response cycles
node $S run --vpc ; node $S probe mvm-… --only egress   # Network Connector + DNS Firewall
```

## Choices made for the spike

- **x86_64, not the ARM64 default.** agent-browser installs Chrome for Testing, which has no linux-arm64 build.
- **Debian `node:22-bookworm` container base**, for parity with the reference's `.sandcastle/Dockerfile` and for Chrome's apt dependencies. Lambda recommends its AL2023 image because its OpenSSL is snapshot-safe. Debian's is not, so processes started before the snapshot (dockerd, Postgres) share initial DRBG state across MicroVMs. Processes started during a Run seed fresh.
- **The reference repo has no Postgres.** It uses SQLite (`better-sqlite3`). The spike checks Postgres two ways: natively, as a plain process on loopback, and as a Docker container in the Testcontainers style.
- **Exec is an HTTP job API inside the VM, behind Lambda's JWE-authenticated endpoint.** The token is scoped to port 8080, so hooks on 9000 are not reachable with it. `SHELL_INGRESS` is for debugging only.
- **No GitHub credentials anywhere.** The checkout arrives as a git bundle in the code artifact.

## Prices (us-west-2, Pricing API, read 2026-12-02)

| Item | x86_64 | ARM64 |
| --- | --- | --- |
| vCPU | $0.0000326557 per vCPU-second ($0.1176/h) | not returned |
| Memory | $0.0000043235 per GB-second ($0.0156/h) | $0.0000036667 per GB-second |
| Snapshot write (suspend) | $0.0038/GB | |
| Snapshot read (launch, resume) | $0.00155/GB | |

The baseline is billed while running, and usage above the baseline is billed per second for its active duration. A 4 GB / 2 vCPU baseline costs about **$0.30 per running hour** before burst.

## Results (2026-12-02, us-west-2, account quotas at defaults)

Raw rows are in `results/measurements.jsonl`.

| Question | Result |
| --- | --- |
| Availability | `al2023-1` base image, versions 0–4, available in us-west-2. x86_64 builds work (base version 4.2). |
| Snapshot builds and fits | Yes. The build takes **248 s**, or **309 s** with the checks warmed in `/validate`. The container image is about 1.6 GB. A restored VM uses **5.6 GB of a 63 GB disk** (4 GB baseline). The repo with `node_modules` is 814 MB, and Chrome is 413 MB. |
| Docker | Works with the default overlay2 driver, given `additionalOsCapabilities: ["ALL"]` and dockerd started from `CMD`. A pulled `postgres:17-alpine` container starts and answers `select version()`. It is pre-pulled into the snapshot. |
| Postgres as a process | Postgres 15 runs on loopback, started before the snapshot. |
| Fast local checks | `npm run check` passes: format, oxlint, typecheck, boundaries, module checks, and 675 tests. |
| First check after restore | **58 s** cold and **3.9 s** warm, with the same CPU time (13 s user). The first touch pages in the snapshot lazily. Running `npm run check` in the `/validate` hook cuts the first run to **4.7 s**. |
| Start-from-snapshot latency | Measured with the SDK, from `RunMicrovm` to the first HTTP response from agentd. Image v1: p50 **2.5 s** (2.2–2.9, n=5). Image v2, with the checks warmed: p50 **3.0 s** (2.6–3.1, n=5). EIP connector: p50 2.4 s (n=3). NAT connector: p50 2.9 s (n=3). `RunMicrovm` itself returns in about 190 ms. |
| Suspend / resume | **1.6 s / 3.2 s** wall time, through the CLI. Processes, Postgres and warm caches survive. The checks run in 4.1 s after resume. |
| Delta fetch | `git fetch origin live-run-through` takes 0.28 s from the snapshot's checkout, through the NAT connector. |
| Visible resources | With a 4 GB baseline, the VM sees **8 vCPU and 16 GB**, the 4× burst. |
| Credentials in the VM | IMDS at `169.254.169.254` answers IMDSv2 and lists `execution_role`. Agent code can mint the execution role's credentials, as §8.1 assumes. No AWS keys are in the environment. |
| DNS | The VM resolves through `127.0.0.2` and `169.254.53.53`. With Lambda's `INTERNET_EGRESS` connector, queries to 8.8.8.8 time out, so only the platform resolver answers. |
| VPC egress, service-managed EIP connector | **Broken.** Every outbound TCP connection times out, including a direct IP the SG allows. Flow logs show the ENI's outbound SYNs to 443 mostly `REJECT`ed, despite an SG that allows tcp/443 to 0.0.0.0/0 and default NACLs. Each ENI also gets a steady stream of rejected inbound SYNs from one AWS address (about 8,200 from 34.222.131.122 on one ENI; the other ENI shows the same from 184.35.252.236). Not explained by the docs. Treat it as a service issue to raise with the Lambda team. |
| VPC egress, NAT gateway connector | **Works.** `registry.npmjs.org` and `github.com` return 200. `example.com` and `pypi.org` fail, because DNS Firewall answers NXDOMAIN (confirmed with `dig`). `npm ping` and `git ls-remote` against GitHub succeed. |
| DNS Firewall bypass | With an allow-all SG, `dig @8.8.8.8 example.com` resolves, and `https://1.1.1.1` connects. DNS Firewall alone is not an egress control. It needs an SG that limits port 53 to the VPC resolver (as the EIP connector's SG does) plus a Network Firewall or proxy for direct-IP traffic, as §8.1 says. |
| Quota increases | x86_64 memory 2,048 → 4,096 GB: **auto-approved in under 1 s**. `RunMicrovm` rate 5 → 20/s: went to a support case (`CASE_OPENED`) at 23:58 UTC. Still open on 2026-12-03, and not expected to be approved. That doesn't block the decision: 5/s is 300 Runs a minute, and memory caps concurrency first (ADR-0005). |

### Cost per Run (compute only, x86_64, us-west-2)

At a 4 GB / 2 vCPU baseline ($0.297 per running hour), a 30-minute implement Run costs about **$0.15** at baseline. It costs about $0.17 with a minute of full burst for the checks, and about $0.18 with launch snapshot reads (≤ 10 GB × $0.00155). A suspended VM costs storage only. Bedrock tokens will dominate this by an order of magnitude. Billed figures were not checked: Cost Explorer lags by a day.

### Gotchas found

- `--image-identifier` must be an ARN. The docs' bare-name examples fail with `Invalid ARN format`.
- EC2 rejects apostrophes in security group rule descriptions, which only shows at deploy time.
- `get-network-connector` doesn't return `ElasticIpConfiguration`, even when the connector has service-managed EIPs.
- With Docker-in-Docker under x86 emulation on an Apple-silicon Mac, `runc` fails ("broken pipe"). It works natively in the MicroVM.
- Debian's OpenSSL is not snapshot-safe. Long-running processes started before the snapshot share DRBG state across MicroVMs. A production image should use the AL2023 container base or `openssl-snapsafe-libs`.
