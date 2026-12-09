# Software Factory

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
