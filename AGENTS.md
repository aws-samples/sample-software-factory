# Software Factory

> **AI-Factory fork rules.** This repository is `devops-king-max/sample-software-factory`, a fork of `aws-samples/sample-software-factory`. The rules in this box come first. The upstream text below still applies wherever this box says nothing.
>
> - **Work tracking.** Tasks live in [`docs/ai-factory/ROADMAP.md`](docs/ai-factory/ROADMAP.md). Phases, exit criteria and risks are in [`docs/ai-factory/PLAN.md`](docs/ai-factory/PLAN.md). Claim a task in its row (status `wip` plus your id, pushed to `main`) before you create its branch. This fork does not use the upstream's GitHub Issues triage.
> - **Branches.** One task per branch, named `<type>/aif-<nnn>-<slug>`. Work in a git worktree, never in the primary checkout. Open a PR to this fork's `main`. Never force-push `main`, and never rewrite its history.
> - **Gate.** `npm run ci` must be green before a PR merges. A docs-only change may skip it. After any change under `runner/image`, also run the Docker runner contract (`SF_RUNNER_DOCKER=1`). On an arm64 Mac its Docker-in-Docker check fails under Rosetta (AIF-104), so name that limit in the PR.
> - **Upstream.** Sync on purpose, through a PR that merges `upstream/main`. Read the new ADRs before merging. Never cherry-pick changes from upstream without telling anyone.
> - **Deploy and spend.** Only a human runs `cdk deploy` or `cdk destroy`, creates AWS resources, or raises Bedrock quotas. Agents may run `cdk synth`, and AWS calls that only read.
> - **Secrets.** Never commit a GitHub App key, an AWS credential, or a `.pem` file. The App key lives only in Secrets Manager (`software-factory/github-app-private-key`).
> - **Autonomy.** A change to `src/config/target-repos.ts` that sets `autonomous: true`, or that changes `requiredChecks` or `protectedPaths`, needs the owner's review. That file is the only switch that lets the factory merge by itself.
> - **Language.** Code, comments, commit messages and docs are in English.

The goal of this project is to implement an AI coding software factory. The basic pattern is provided by the AI Hero course, and AWS services provide the infrastructure. We want AWS services that help overcome the scaling problems software factories run into.

## AI Hero

The AI Hero course on software factories provides an example implementation: https://github.com/ai-hero-dev/cohort-005-project. You'll have to read the source code; the repo is structured as a series of exercises, not a standalone final product.

## Components

The AI Hero course defines these components of a factory (reference: https://github.com/ai-hero-dev/cohort-005-project/blob/live-run-through/.agents/skills/software-factory/SKILL.md):

* Ticket tracker
* Git host
* Orchestrator
* Runner
* Observability

## AWS service mappings

Here are potential AWS services for each component.

* Ticket tracker: AWS has no direct ticket tracking solution. A traditional ticket tracker may run into scale or concurrency problems, and a distributed messaging system like SQS or Kinesis may offer advantages.
* Git host: AWS doesn't offer a differentiated platform here. AWS CodeCommit may offer a scaling solution as a mirror for very busy factories.
* Orchestrator: Orchestrators like GitHub Actions are fairly naive. An orchestrator should be responsible for job queueing, resource sharing, and scheduling, akin to the YARN job scheduler in Hadoop. AWS has offerings like AWS Batch and Step Functions that have some of these characteristics.
* Runner: AgentCore Runtime
* Observability: AgentCore Observability

## Evidence

We should do external research to find stories about where software factories break at scale. For example, Anthropic described why they replaced Git: https://www.anthropic.com/research/redesigning-source-control.

## Agent skills

### Issue tracker

Issues are tracked in this repository's GitHub Issues.

### Triage labels

Default canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Working agreements

- A human deploys the CDK app (`npx cdk deploy SoftwareFactory`). Agents don't deploy.
- `package-lock.json` must resolve from `https://registry.npmjs.org/`. The Lambda images run `npm ci` in Docker with no private registry credentials, so a lockfile pointing at a private mirror breaks the deploy.
- Run one load test at a time, don't deploy while one is running, and tear it down after the report. See the README's load-test section.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
