// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Cleans up after a load run (#19): closes its Tickets and their factory PRs, deletes their `agent/<n>` branches and
// the run's label, in each repo the run filed in (#40). It never comments, since a collaborator's PR comment would
// start a rework Run.
//
//   npx tsx scripts/load/teardown.ts --repo owner/load-test[,owner/load-test-2,...] --run-id a1 --yes
//
// Without --yes it only lists what it would do. Merged work stays on main: teardown never touches main.
import { args, checkRepos, gitHub, loadLabel, required, type GitHub } from "./github.js";

interface Issue {
  readonly number: number;
  readonly state: string;
  readonly pull_request?: unknown;
}

interface Pull {
  readonly number: number;
  readonly state: string;
}

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const repos = checkRepos(required(opts, "repo"));
  const label = loadLabel(required(opts, "run-id"));
  const apply = opts.get("yes") === "true";
  const github = gitHub();
  for (const repo of repos) await tearDown(github, repo, label, apply);
}

async function tearDown(github: GitHub, repo: string, label: string, apply: boolean): Promise<void> {
  const tickets = (await github.pages<Issue>(`/repos/${repo}/issues?state=all&labels=${encodeURIComponent(label)}`)).filter((i) => !i.pull_request);
  console.log(`${tickets.length} Tickets labelled ${label} in ${repo}.${apply ? "" : " Dry run: pass --yes to clean up."}`);

  for (const t of tickets) {
    const branch = `agent/${t.number}`;
    const [owner] = repo.split("/");
    const open = await github.pages<Pull>(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    const branchExists = (await github.request("GET", `/repos/${repo}/git/ref/heads/${branch}`, undefined, [404])).status === 200;
    const actions = [...open.map((p) => `close PR #${p.number}`), ...(branchExists ? [`delete ${branch}`] : []), ...(t.state === "open" ? [`close #${t.number}`] : [])];
    console.log(`${repo}#${t.number}: ${actions.length ? actions.join(", ") : "nothing to do"}`);
    if (!apply) continue;
    for (const p of open) await github.request("PATCH", `/repos/${repo}/pulls/${p.number}`, { state: "closed" });
    if (branchExists) await github.request("DELETE", `/repos/${repo}/git/refs/heads/${branch}`, undefined, [404, 422]);
    if (t.state === "open") await github.request("PATCH", `/repos/${repo}/issues/${t.number}`, { state: "closed", state_reason: "not_planned" });
  }

  if (apply) {
    await github.request("DELETE", `/repos/${repo}/labels/${encodeURIComponent(label)}`, undefined, [404]);
    console.log(`Deleted the ${label} label in ${repo}.`);
  }
}

await main();
