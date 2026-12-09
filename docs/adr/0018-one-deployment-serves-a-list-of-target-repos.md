# One deployment serves a list of Target repos, given in the TargetRepo parameter

The core always modelled several Target repos: a registry entry, a snapshot, a merge lane and a share of slots per repo, and the GitHub App adapter's listings, tokens and repo check already took a list. Only the stack took one repo, so multi-repo behaviour was simulated, never deployed (#40).

## Decision

**The `TargetRepo` parameter takes one `owner/name`, or several joined by commas, with no spaces.** Its allowed pattern now accepts a list. The parameter keeps its name and stays required with no default, so the deployed stack's single repo is still valid and a deploy with no new parameters keeps it. A multi-repo deploy names the list once:

```bash
npx cdk deploy SoftwareFactory --profile <your profile> --require-approval never --parameters TargetRepo=owner/repo-a,owner/repo-b
```

Later deploys without `--parameters` keep the list, as they keep any parameter.

**The core checks the list at each invocation** (`parseTargetRepoList`): each entry must be `owner/name`, and none may repeat. A bad list fails every poll, which the stalled-intake alarm reports, rather than serving part of a fleet.

**The list says which repos the factory works on; the registry still says how.** Each deployed repo is polled, snapshotted, laned and capped on its own, with its registry entry looked up by name. A deployed repo with no entry gets the conservative default: not Autonomous, the default models, and a share of 1. No deploy-time value can make a repo Autonomous or change its share.

**The factory's GitHub App must be installed on every listed repo.** The intended setup is one installation, on one organization, covering the list. The adapter already looks up the installation per repo and mints each token for one repo, so nothing changes there. A listed repo the App can't reach fails every poll, since one poll lists every repo, so check the installation before deploying the list. Snapshot builds carry on for the other repos. Snapshot images are already named per repo, and the IAM policies already cover every `sf-runner-*` image, so neither changes.

**GitHub request log entries carry their repo**, so a load report can count requests and writes per repo as well as in total. The load scripts take `--repo` as the same comma-separated list. The driver deals Tickets to the repos round robin, at one interval for the whole run, since GitHub's content-creation limit counts the operator's writes across repos.

## Alternatives considered

- **A CDK context value (`-c targetRepos=...`):** the list would be known at synth, so the synth could check it against the registry. But the parameter would still be required, and two sources for one value invite them to disagree. A context value would also be lost on any deploy that forgot it, where a parameter keeps its last value.
- **A new `TargetRepos` parameter of type `CommaDelimitedList`:** the existing stack would need it set on the next deploy, or a default, and the old parameter would have to stay or be removed in a coordinated change. Changing the existing parameter's type in place is riskier than widening its pattern.
- **Serve every repo in the registry:** this would tie a deploy's repos to a code change, and a test repo would have to be registered to be served. The registry stays a policy file, reviewed with the factory.

## Consequences

- The list becomes the core Lambda's `TARGET_REPOS` variable. Lambda allows 4 KB of variables in all, so the parameter is capped at 1,024 characters: about 30 repos of typical length. A larger fleet needs the list somewhere else, such as an S3 object or SSM parameter.
- Each poll lists 3 endpoints per repo, one repo after another, within the core Lambda's 5-minute timeout. `docs/research/polling-cost.md` estimates polling's ceiling at about 23 busy repos per installation at the default write budget, plus a few hundred quiet ones. So a list of 30 busy repos can outrun the installation's REST budget before it reaches the parameter's cap.
- Slot fairness needs registry entries. With no `concurrencyShare` set, every repo may take the whole cap. Give each repo a share below 1 to keep one repo's burst from starving the others (ADR-0009).
- Multi-repo behaviour is now measurable on the deployed factory. None of it has been measured yet.
