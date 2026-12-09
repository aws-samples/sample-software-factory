// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Files a burst of Tickets in one or more load-test Target repos (#19, #40). Each Ticket carries the load run's label
// and a Task label, so the factory starts on it at the next poll. Files are spaced to stay well under GitHub's
// content-creation limit, which counts the operator's writes across every repo, so the spacing is for the whole run.
//
//   npx tsx scripts/load/driver.ts --repo owner/load-test[,owner/load-test-2,...] --run-id a1 --count 100
//       [--task implement|explore] [--templates tickets.json] [--interval-sec 3] --yes
//
// With several repos, Tickets are dealt round robin: the first to the first repo, the second to the second, and so on.
// Without --templates, each Ticket asks for one new file (`load/<run-id>/<n>.md`), which suits the stub agent.
// --templates is a JSON array of { "title": ..., "body": ... } for real agents, dealt the same way. Without --yes it
// only prints the plan.
import { readFile } from "node:fs/promises";
import { args, checkRepos, dealToRepos, gitHub, loadLabel, required } from "./github.js";

interface Template {
  readonly title: string;
  readonly body: string;
}

const TASK_LABELS = { implement: "agent:implement", explore: "agent:explore" } as const;

async function main(): Promise<void> {
  const opts = args(process.argv.slice(2));
  const repos = checkRepos(required(opts, "repo"));
  const runId = opts.get("run-id") ?? new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const label = loadLabel(runId);
  const task = (opts.get("task") ?? "implement") as keyof typeof TASK_LABELS;
  if (!(task in TASK_LABELS)) throw new Error("--task must be implement or explore");
  const intervalSec = Number(opts.get("interval-sec") ?? "3");
  if (!(intervalSec >= 1)) throw new Error("--interval-sec must be at least 1, to stay under GitHub's content-creation limit");

  const templates: Template[] = opts.has("templates")
    ? (JSON.parse(await readFile(opts.get("templates")!, "utf8")) as Template[])
    : Array.from({ length: Number(required(opts, "count")) }, (_, i) => ({
        title: `Load ${runId} #${i + 1}: add load/${runId}/${i + 1}.md`,
        body: `Load test ${runId}. Add a file \`load/${runId}/${i + 1}.md\` containing one line: \`Ticket ${i + 1} of load run ${runId}\`. Change nothing else.`,
      }));
  if (templates.length === 0 || templates.some((t) => typeof t.title !== "string" || typeof t.body !== "string")) throw new Error("no Tickets to file, or a template without a title and body");
  const plan = dealToRepos(templates, repos);

  const perRepo = repos.map((r) => `${plan.filter((p) => p.repo === r).length} in ${r}`).join(", ");
  console.log(`Load run ${runId}: ${templates.length} Tickets (${perRepo}), labelled ${label} and ${TASK_LABELS[task]}, one every ${intervalSec} s (about ${Math.ceil((templates.length * intervalSec) / 60)} min).`);
  if (opts.get("yes") !== "true") {
    console.log("Dry run. Pass --yes to file them.");
    return;
  }

  const github = gitHub();
  const filed = new Map<string, number[]>(repos.map((r) => [r, []]));
  for (const [i, { repo, item: t }] of plan.entries()) {
    const { data } = await github.request<{ number: number }>("POST", `/repos/${repo}/issues`, { title: t.title, body: t.body, labels: [label, TASK_LABELS[task]] });
    filed.get(repo)!.push(data.number);
    console.log(`${i + 1}/${plan.length}: ${repo}#${data.number}`);
    if (i < plan.length - 1) await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
  for (const [repo, numbers] of filed) if (numbers.length > 0) console.log(`Filed ${repo}#${numbers[0]} to #${numbers.at(-1)}.`);
  console.log(`Report with: npx tsx scripts/load/report.ts --repo ${repos.join(",")} --run-id ${runId} --profile <profile> --region <region>`);
}

await main();
