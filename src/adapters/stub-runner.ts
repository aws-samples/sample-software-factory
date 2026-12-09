// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The stub Runner: stands in for the Lambda MicroVM Runner (#12) and runs no agent. For implement and rework Runs it
// makes one fixed commit on top of the Run's branch tip (or main, for a new branch) and leaves it as a git bundle.
// It has no GitHub credential and no git remote: it reads the repo only from the Run's seed bundle, which the factory
// fetched outside the Runner, so private Target repos work.
// A rework Run whose base moved first merges main's tip (from the seed) into the branch, as one merge commit with the
// branch tip as first parent, so the branch only moves forward; a conflict fails the Run, since the stub can't resolve it.
// Every other Task fails the Run, so the stub can never produce a Verify result or a review the factory would trust.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactStore } from "./artifacts.js";
import { runKey } from "./artifacts.js";
import { commitFiles, createBundle, git } from "./git.js";
import { SEED_MAIN_REF, SEED_REF } from "./github-app/github-app-adapter.js";
import { BUNDLE_ARTIFACT, RESULT_ARTIFACT, SEED_ARTIFACT, START_ARTIFACT, type RunResult, type StartRequest } from "./workflow-runner.js";

export interface StubRunnerOptions {
  readonly artifacts: ArtifactStore;
  readonly now?: () => Date;
}

export const STUB_IDENT = { name: "software-factory stub Runner", email: "stub-runner@software-factory.invalid" };

export async function runStubRunner(runId: string, options: StubRunnerOptions): Promise<void> {
  const body = await options.artifacts.get(runKey(runId, START_ARTIFACT));
  if (!body) throw new Error(`no start request for Run ${runId}`);
  const start = JSON.parse(Buffer.from(body).toString("utf8")) as StartRequest;
  if (start.task !== "implement" && start.task !== "rework") throw new Error(`the stub Runner does not do ${start.task} Runs`);

  const seed = await options.artifacts.get(runKey(runId, SEED_ARTIFACT));
  if (!seed || !start.baseSha) throw new Error(`no seed for Run ${runId}`);
  const base = start.baseSha;
  const dir = await mkdtemp(join(tmpdir(), "stub-runner-"));
  try {
    const run = (args: string[]) => git(args, { cwd: dir });
    await run(["init", "--bare", "-q", "."]);
    const seedPath = join(dir, "seed.bundle");
    await writeFile(seedPath, seed);
    await run(["fetch", "-q", "--no-tags", seedPath, `${SEED_REF}:${SEED_REF}`, `${SEED_MAIN_REF}:${SEED_MAIN_REF}`]);
    if ((await run(["rev-parse", SEED_REF])).stdout.trim() !== base) throw new Error(`Run ${runId}'s seed doesn't hold ${base}`);

    // Catch up with a base that moved: merge main's tip, as the seed has it (it may be newer than the Trigger's tip).
    const catchUp = start.task === "rework" && start.triggers.some((t) => t.baseMoved !== undefined);
    let merge: { tree: string; main: string } | undefined;
    if (catchUp) {
      const main = (await run(["rev-parse", SEED_MAIN_REF])).stdout.trim();
      if (start.mainSha !== undefined && main !== start.mainSha) throw new Error(`Run ${runId}'s seed doesn't hold main at ${start.mainSha}`);
      const merged = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", base, main], { cwd: dir, allowFailure: true });
      if (merged.code === 1) throw new Error(`Run ${runId}: merging main (${main}) into ${start.branch} conflicts in ${merged.stdout.split("\n").slice(1).filter(Boolean).join(", ")}`);
      if (merged.code !== 0) throw new Error(`Run ${runId}: git merge-tree failed: ${merged.stderr.trim()}`);
      merge = { tree: merged.stdout.split("\n")[0]!.trim(), main };
    }

    // Outside `.factory/`, which holds the Check recipe: a change there always needs a human merge (#18).
    const path = `factory-stub/ticket-${start.ticket}.md`;
    const previous = await git(["show", `${merge?.tree ?? base}:${path}`], { cwd: dir, allowFailure: true });
    const line = `- ${start.task} Run ${runId}\n`;
    const content = previous.code === 0 ? previous.stdout + line : `# Stub Runner commits for Ticket #${start.ticket}\n\n${line}`;
    const head = await commitFiles({
      cwd: dir,
      parent: base,
      ...(merge ? { mergeParents: [merge.main], tree: merge.tree } : {}),
      files: { [path]: content },
      message: merge
        ? `Stub rework Run for #${start.ticket}: merge main (${merge.main})\n\nRun ${runId}. No agent ran; this is the stub Runner's fixed commit.\n`
        : `Stub ${start.task} Run for #${start.ticket}\n\nRun ${runId}. No agent ran; this is the stub Runner's fixed commit.\n`,
      ident: STUB_IDENT,
      ...(options.now ? { date: options.now() } : {}),
    });

    const out = join(dir, "out.bundle");
    await createBundle({ cwd: dir, head, base, ...(merge ? { excludes: [merge.main] } : {}), outPath: out });
    await options.artifacts.put(runKey(runId, BUNDLE_ARTIFACT), await readFile(out));
    const result: RunResult = { commits: { headSha: head, baseSha: base } };
    await options.artifacts.put(runKey(runId, RESULT_ARTIFACT), JSON.stringify(result));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
