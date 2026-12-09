# Fully loaded cost per merged Ticket, from what was already spent

Studied 2026-12-09 for #41, from Cost Explorer, CloudWatch metrics and Logs Insights on the test account (us-west-2), the load-test reports, and `infra/`. Read-only: no load test, deploy or write to AWS. Every number is marked **measured** (Cost Explorer or CloudWatch), **list** (a price times a deployed quantity) or **estimate** (my arithmetic on those). Prices are what Cost Explorer billed, before credits and free tier, unless a row says otherwise.

## The answer

- **An idle deployment costs about $645 a month, and 97% of it is networking** (list). Two AWS Network Firewall endpoints are $577 of it, the NAT gateway $33, and the Bedrock interface endpoint $15. The rest of the stack (Lambda, Step Functions, DynamoDB, S3, logs, alarms, secrets, keys) is about $17. An idle day measured $20.98, or $638 a month, on 2026-12-07.
- **With the merge lane, a merged Ticket costs about $0.19 in variable cost** (measured): $0.21 in b2 and $0.16 in b3, with real agents. Bedrock is a bit over half of it ($0.10–$0.11), and MicroVMs most of the rest ($0.05–$0.09). Every other service together is $0.011–$0.014, and more than half of that is CloudTrail, which this account pays only because it keeps four trails.
- **The fixed cost dominates below about 110 Tickets a day.** Fully loaded, a merged Ticket costs about $2.31 at 10 Tickets a day, $0.66 at 45 and $0.33 at 150 (estimate), before reviewer time.
- **Reviewer time will likely be the largest cost, and no load test measured it.** At an illustrative $100 an hour, each reviewer minute per Ticket adds $1.67, more than the whole AWS cost per Ticket at 45 a day.
- **b1's $1.90 becomes $2.73 per merged Ticket.** Three things the earlier estimate missed: MicroVM snapshot reads ($1.74 of the run), the 10% premium Bedrock charges on `us.` cross-region profiles, and the smaller services. The lane's effect stands: from $2.73 to about $0.19 per merged Ticket, because 23 of 24 Tickets merged instead of 3.
- **Two things to fix or check:** MicroVM snapshot storage grew from 39 GB to 88 GB on 2026-12-08, and nothing in `src/` deletes old image versions. And the factory's own spend alarms price tokens 10% below what Bedrock bills (`infra/bedrock-spend-alarms.ts` uses first-party prices).

## Method

**What belongs to the factory.** The account runs other workloads, and Cost Explorer has no cost allocation tag for the stack: only `aws:createdBy` and `Project` are active, so `aws:cloudformation:stack-name` and `software-factory:task` can't be used. Resource-level data isn't enabled either. So costs were attributed by service, usage type and region (us-west-2), and checked against the stack's resources (`aws cloudformation list-stack-resources`):

- Usage types only the factory creates: Network Firewall endpoint hours (the stack's two firewalls), Lambda MicroVM usage, the us-west-2 VPC endpoint hours (the account's only interface endpoint there), Step Functions state transitions, DynamoDB request units, and Route 53 DNS Firewall queries.
- Shared usage types, taken as the factory's share: one of the four NAT gateways in us-west-2 (`nat-0ee8756eef4a9f00c`, in the factory's VPC), one public IPv4 address (its EIP), one KMS key ("encrypts the operational alarm topic"), one secret, and the factory's 12 alarms.
- **Bedrock from the factory's own metrics, not the bill.** Cost Explorer's Bedrock lines include other users of the same models in the account, such as interactive agent sessions. For example, the b3 window shows 396 calls on the `us.anthropic.claude-opus-5-5` system profile that weren't the factory's. So Bedrock comes from `AWS/Bedrock` metrics per application inference profile (input, output, cache-read and cache-write tokens, `ModelId` = the profile ID), priced at the rates Cost Explorer billed. Checked on 2026-12-04, when only the factory used these models: $1.13 from the metrics, against $1.13 billed.
- **CloudWatch Logs from `AWS/Logs IncomingBytes`** on the factory's 7 log groups, because the account's ingestion bill is mostly other workloads.

**Variable cost per load test.** Cost Explorer's hourly granularity is enabled. For each test I summed its hours, at list prices, and subtracted an idle baseline: the mean of 07:00–13:59Z on 2026-12-08, between a2 and b1. Two hours held parts of two tests: 19:00 (b2's tail and a3's start) and 20:00 (a3's tail and b3). Those were split using the core's `run-outcome` log entries in 10-minute bins. MicroVM vCPU and memory were split by slot-hold seconds (`durationMs − queueWaitMs`), and the rest by Run count. b2 took 27% of hour 19 by hold time. b3 took 87% of hour 20 by hold time and 80% by Runs.

**Billed rates** (us-west-2, 2026-12-08):

| Usage | Rate | Basis |
| --- | --- | --- |
| Opus 5.5, `us.` profile | $22 output, $5.50 cache write, $0.22 cache read, $4.40 input, per million tokens | Cost Explorer quantity and cost. 1.1× Anthropic's first-party prices |
| Sonnet 5.5, `us.` profile | $11, $2.75, $0.11, $2.20 | Same |
| MicroVM vCPU | $0.0000327 per vCPU-second | $7.53 / 230,610 |
| MicroVM memory | $0.0000043 per GB-second | $1.88 / 435,712 |
| MicroVM snapshot read | $0.00155 per GB | $16.82 / 10,875 |
| MicroVM snapshot storage | $0.000108 per GB-hour | $0.10 / 925 on 2026-12-07 |
| Network Firewall endpoint | $0.395 an hour | $18.96 / 48 h |

A MicroVM (2 vCPU and 4 GiB, from `src/adapters/microvm/snapshots.ts` and the billed vCPU-to-memory ratio) costs about $0.30 an hour while it runs. Each launch also reads about 4.9 GB of snapshot, $0.0076. That is 5,843 GB over a4's 1,196 Runs, and 1,954 GB over a5's 399.

**Uncertainty.** Bedrock: about ±2%, from the 2026-12-04 check. MicroVM and the other services: about ±5% for tests in hours of their own (b1, a4, a5), and about ±10% for b2 and b3, which share an hour with a3. CloudTrail: about ±50%, because other workloads' API activity varies by hour. Fixed cost: within $10 of the list figure, apart from one open question on the NAT gateway (below).

## 1. Fixed monthly cost of an idle deployment

The cost with no Tickets: 730 hours, at the list rates above, cross-checked against 2026-12-07. That was the last full day without a load test, with no factory Bedrock calls and one snapshot rebuild. 2026-12-09 from 16:30Z isn't idle (b4).

| Service | What | List, per month | Measured, 2026-12-07 × 30.4 |
| --- | --- | --- | --- |
| Network Firewall | 2 endpoints (one per AZ) × 730 h × $0.395 | $576.70 | $576.70 (48 endpoint-hours, $18.96 a day) |
| NAT gateway | 1 × 730 h × $0.045 | $32.85 | $32.85 (24 h, $1.08 a day) |
| VPC interface endpoint, Bedrock runtime | 2 AZs × 730 h × $0.01 | $14.60 | $14.60 (48 h, $0.48 a day) |
| Public IPv4 | the NAT gateway's EIP, 730 h × $0.005 | $3.65 | $3.65 |
| MicroVM snapshot storage | 39–88 GB × 730 h × $0.000108 | $3.0–$6.9, growing (below) | $3.04 (925 GB-hours) |
| CloudWatch alarms | 12 alarms, 46 alarm metrics × $0.10 (each Bedrock spend alarm sums 8 metrics) | $4.60 | about $4.50 (the factory's share of the account's alarm-months) |
| Lambda functions | the core's poll, sweep and snapshot ticks: 78 calls and 112 GB-seconds an hour | $1.38 | $0 (free tier) |
| ECR | the Lambda images, in the CDK assets repo shared with other apps | up to $1.30 | not separable |
| KMS | 1 customer-managed key | $1.00 | $1.00 |
| Snapshot rebuilds | at least one a day, about $0.03–$0.06 each | about $1 | $0.91 ($0.03 that day) |
| Secrets Manager | 1 secret, 1,760 reads a day | $0.67 | $0.67 |
| DynamoDB, EventBridge Scheduler, S3, CloudWatch Logs, DNS Firewall, SQS, SNS | 615 read units an hour, 1,872 scheduled calls a day, a 19 MB bucket, 1.4 MB of logs a day | about $0.20 | about $0.10 |
| **Total** | | **about $645** | **about $638** |

Networking is $627.80 of the $645. The rest of the stack is about $17. The table leaves out CloudTrail: this account keeps four trails, so every management event past the first copy costs $2 per 100,000, but an account with one trail pays nothing for them.

**The NAT gateway question.** AWS waives NAT gateway hours one for one against Network Firewall endpoint hours in the same VPC. Cost Explorer shows a `USW2-NFW-Discount-Hours` line (48 hours a day, $0), but the NAT gateway hours are billed in full. If the waiver comes off the invoice later, the fixed cost is $33 lower.

**Snapshot storage grows.** It was 10 GB on 2026-12-03, 39 GB on 2026-12-07 and 88 GB on the morning of 2026-12-09 (measured, hourly). It jumped on 2026-12-08, when snapshots were rebuilt as `main` moved, at most every 30 minutes (`SnapshotSchedule`). Nothing in `src/adapters/microvm/` deletes old image versions. If old versions are kept, a busy repo rebuilding 48 times a day at about 3.6 GB each would add about $14 a month of storage for each day it runs (estimate). This needs an issue: find out whether Lambda retires old image versions, and if it doesn't, delete them.

**Where the fixed cost could go.** It is almost all the egress design from ADR-0006. One firewall endpoint instead of two halves the $577 and gives up AZ redundancy. Another option is to send egress through a shared inspection VPC that other workloads already pay for. Both are the owner's call. Neither changes the variable cost.

## 2. Variable cost per Run and per merged Ticket

Cost above the idle baseline, for each test's hours. b1 is the pre-lane baseline. b2 and b3 are the only real-agent runs with the merge lane. a3, a4 and a5 use the stub agent, so they have no Bedrock and very short Runs, and they show the orchestration's own cost.

| | b1 | b2 | b3 | a3 | a4 | a5 |
| --- | --- | --- | --- | --- | --- | --- |
| Tickets filed / merged | 24 / 3 | 24 / 23 | 24 / 23 | 100 / 100 | 300 / 299 | 100 / 100 |
| Runs | 249 | 109 | 102 | 400 | 1,196 | 399 |
| Bedrock | $3.57 | $2.51 | $2.37 | – | – | – |
| MicroVM compute | $2.48 | $1.22 | $0.35 | $0.49 | $1.49 | $0.50 |
| MicroVM snapshot reads | $1.74 | $0.85 | $0.77 | $3.01 | $9.04 | $3.02 |
| CloudTrail (this account's extra trails) | $0.21 | $0.20 | $0.18 | $0.65 | $1.17 | $1.19 |
| Step Functions | $0.15 | $0.07 | $0.03 | $0.10 | $0.27 | $0.09 |
| Lambda functions | $0.03 | $0.02 | $0.04 | $0.11 | $0.63 | $0.21 |
| DynamoDB, CloudWatch Logs, S3, EventBridge, Secrets Manager, DNS Firewall, KMS, endpoint bytes | $0.03 | $0.02 | $0.01 | $0.04 | $0.12 | $0.06 |
| **Total** | **$8.20** | **$4.87** | **$3.75** | **$4.39** | **$12.71** | **$5.07** |
| **Per Run** | $0.033 | $0.045 | $0.037 | $0.011 | $0.011 | $0.013 |
| **Per merged Ticket** | **$2.73** | **$0.21** | **$0.16** | $0.044 | $0.043 | $0.051 |
| Per merged Ticket, without CloudTrail | $2.66 | $0.20 | $0.16 | $0.037 | $0.039 | $0.039 |

Per merged Ticket includes what the unmerged Tickets cost. b2 escalated one Ticket and b3 stranded one, and both were paid for.

**Bedrock by Task** (measured, per application inference profile):

| | b2 | b3 |
| --- | --- | --- |
| implement (Opus), 24 Runs | $1.52, $0.063 a Run | $1.51, $0.063 a Run |
| rework (Opus), 6 and 4 Runs | $0.56 | $0.41 |
| review (Sonnet), 29 and 27 Runs | $0.43, $0.015 a Run | $0.45, $0.017 a Run |
| Verify, explore | no model | no model |

Cache reads and writes are most of the tokens. In b3, implement read 522,000 cached tokens and wrote 108,000, against 36,000 output tokens. Its output cost $0.80 and its cache writes $0.60.

**What the numbers say:**

- **The lane cut the cost per merged Ticket from $2.73 to about $0.19.** Runs per merged Ticket fell from 83 (249 / 3) to 4.4–4.7, because the lane ended churn. The cost per Run hardly changed.
- **Snapshot reads, not agent time, are the MicroVM's main cost.** Every launch reads about 4.9 GB, $0.0076, however short the Run. A merged Ticket takes 4 or more Runs, so that is about $0.03, in every test. In b3, with short real-agent Runs (implement work p50 0.6 min), reads cost twice as much as compute. The size of the snapshot drives this, so a larger Target repo costs more per Run.
- **Orchestration is cheap.** Step Functions, Lambda and DynamoDB together cost $0.001–$0.004 per merged Ticket in every test with the lane.
- **Networking costs nothing that varies.** Network Firewall processed 0.0 GB in every day measured, and the NAT gateway about 0.2 GB a day across the account. Agents reach Bedrock on the endpoint, and the snapshot already holds the dependencies. A Target repo whose agents install packages would pay $0.065 per GB at the firewall plus $0.045 at the NAT gateway.

## 3. Fully loaded cost per merged Ticket

A steady rate of Tickets on one Target repo, $645 a month fixed, and $0.19 variable per merged Ticket (the b2 and b3 mean; $0.16–$0.21). A month is 30.4 days. This assumes Tickets the size of b2's and b3's, and their 96% merge rate.

| Tickets a day | Merged a month | Fixed per Ticket | Variable per Ticket | AWS, fully loaded | Reviewer time |
| --- | --- | --- | --- | --- | --- |
| 10 | 304 | $2.12 | $0.19 | **$2.31** | R × W |
| 45 | 1,369 | $0.47 | $0.19 | **$0.66** | R × W |
| 150 | 4,563 | $0.14 | $0.19 | **$0.33** | R × W |

All of these fit under the default write budget of 450 an hour, which allows about 45 Tickets an hour. At 150 a day, also add up to 48 snapshot rebuilds a day ($1.50–$3.00 a day, about $0.01–$0.02 per Ticket). Add the storage they leave behind too, unless old versions are deleted (§1).

**Reviewer time (placeholder; the pilot must measure it).** R is reviewer minutes per merged Ticket, including reading the PR, and the human handling of escalated and stranded Tickets spread over the merged ones. W is the reviewer's loaded cost per minute. At an illustrative $100 an hour, W is $1.67, so R = 1 minute equals the whole AWS cost per Ticket at 45 a day. On a non-Autonomous repo, where every PR waits for a human merge, R is probably several minutes. The load tests ran Autonomous on a test repo, so they measured none of this.

## 4. What a real-agent run with the lane needs to measure

What the data above can't show, and how a pilot or b4 could measure it:

1. **Realistic Ticket sizes.** b2 and b3 were 24 small helpers, at $0.063 of Bedrock per implement Run. Real Tickets will take more tokens and longer Runs. Log the Bedrock cost per Ticket from the per-profile metrics, binned by the size of the diff.
2. **Snapshot size on a real repo.** Snapshot reads are about a fifth of b2's and b3's variable cost, and it scales with the snapshot. Record `Lambda-MicroVM-Snapshot-Read-GB` per Run on a representative large repo.
3. **Egress through the firewall.** Measure `Traffic-GB-Processed` when agents install packages. It was zero here.
4. **Snapshot storage over days.** Measure GB-hours a day over a week of steady traffic, to settle whether old image versions pile up (§1).
5. **Steady traffic, not bursts.** Every test was a burst of 24–300 Tickets. A steady rate shows whether the idle baseline (polls, sweeps, rebuilds) changes under load, and gives Cost Explorer hours that belong to one test.
6. **Attribution without hour-splitting.** Activate the cost allocation tags `aws:cloudformation:stack-name` and `software-factory:task` (an owner action in the Billing console, and a write), and enable resource-level data. Then Cost Explorer can split the bill by stack and by Task directly, and tests that overlap other work no longer need the log-based split.
7. **Reviewer minutes, escalation handling and follow-up defects** per merged Ticket, on a repo with human merges (§3).
8. **More than one repo.** Each Target repo gets its own snapshots and rebuilds. Measure what a second busy repo adds to the fixed cost.

## b4

b4 ran 2026-12-09 from 16:36:18Z: 24 Tickets with real agents, cap 10, the merge lane, the same shape as b3, after #36–#38 (`load-test-b4.md`). All 24 merged, with 101 Runs (4.2 per merged Ticket) and no failed, stranded or escalated Ticket.

**Bedrock, measured** from the factory's per-profile token metrics over 16:30–17:10Z, at the billed rates above:

| | Runs | Output | Cache read | Cache write | Cost |
| --- | --- | --- | --- | --- | --- |
| implement (Opus) | 24 | 33,304 | 581,559 | 110,561 | $1.47, $0.061 a Run |
| rework (Opus) | 3 | 3,444 | 91,070 | 22,084 | $0.22 |
| review (Sonnet) | 27 | 17,834 | 340,628 | 74,386 | $0.44, $0.016 a Run |
| **Total** | | | | | **$2.13, $0.089 per merged Ticket** |

Uncached input was under 700 tokens in all. Against b3 ($2.37, $0.103 per merged Ticket), the cost per Run is the same; b4 merged all 24 Tickets and needed one rework fewer.

**Still to add from Cost Explorer**, once its hourly data for 16:00–17:00Z is in (it lags about 12 hours): MicroVM compute and snapshot reads, and the smaller services, by the method in §2. Snapshot reads alone should be about $0.77 (101 launches at about $0.0076). If MicroVM compute is like b3's, b4's variable cost lands near $0.15–0.17 per merged Ticket, in line with b2 and b3.

## What couldn't be attributed

- **Bedrock in Cost Explorer.** Other users of Opus 5.5 and Sonnet 5.5 in the account bill under the same usage types. The factory's share comes from its profile metrics instead. On 2026-12-08 that was $8.54 of the $13.13 billed for those two models. Opus 4.7 ($40 that day) isn't the factory's, because no factory profile copies it.
- **ECR.** The Lambda images sit in the CDK assets repo, which other CDK apps share: 61 images, 12.8 GB before layer de-duplication. At most $1.30 a month is the factory's.
- **CloudTrail.** It depends on the account's trails, and other workloads' events move it by hour. A 2-minute sample during a5 (2,599 management events) was mostly the factory's: `GetMicrovm` (755), `AssumeRole` (356), `CreateLogStream` (261), and `StartExecution` and image lookups (68 each).
- **Lambda's free tier and Step Functions' free tier** made most function and transition charges $0 on the bill. The tables price them at list.
- **Measurement overhead** (Logs Insights scans and `GetMetricData` from the load-test report) is left out. It is cents a day.
- **AgentCore** ($0.96 on 2026-12-08) isn't the factory's: the Runner is Lambda MicroVMs.
