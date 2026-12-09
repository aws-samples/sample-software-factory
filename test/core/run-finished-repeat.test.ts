// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// The Run workflow repeats runFinished after a transient failure (#31, ADR-0014). Wherever in runFinished the failure
// comes, and whether the failed GitHub call landed or not, the repeat ends the Run as one that never failed would:
// the same Runs start, the same outcomes are recorded, and the branches and main end up the same. What it may leave
// behind is a second check run, review or comment, or a missing status comment.
import { describe, expect, it } from "vitest";
import { GitHubTransientError } from "../../src/adapters/github-app/installation-tokens.js";
import { MERGE_TURN_TIMEOUT_MS } from "../../src/core/factory-core.js";
import { createFactoryCore, defineTargetRepos, type GitHubPort } from "../../src/core/index.js";
import { FakeClock } from "../../src/fakes/fake-clock.js";
import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FakeLedger } from "../../src/fakes/fake-ledger.js";
import { FakeRunner } from "../../src/fakes/fake-runner.js";

const REPO = "factory-org/target";
const COLLABORATOR = "alice";
const T0 = new Date("2026-12-01T12:00:00Z");
const TICKETS = [1, 2];

/** Once armed, fails the `at`-th GitHub call: before it reaches GitHub, or after it landed (its answer lost). */
function failingAt(fake: FakeGitHub) {
  const state = { armed: false, at: 0, calls: 0, when: "before" as "before" | "after", failed: undefined as string | undefined };
  const port = new Proxy(fake as unknown as GitHubPort, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const call = () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        if (!state.armed || ++state.calls !== state.at) return call();
        state.armed = false;
        state.failed = String(prop);
        if (state.when === "after") await call();
        throw new GitHubTransientError(0, "POST", `/repos/${REPO}/${String(prop)}`, "fetch failed (ECONNRESET)");
      };
    },
  });
  return { state, port };
}

function factory(github?: (fake: FakeGitHub) => GitHubPort) {
  const clock = new FakeClock(T0);
  const fake = new FakeGitHub(clock);
  const runner = new FakeRunner({ branchTip: (repo, branch) => fake.branchHead(repo, branch) });
  const ledger = new FakeLedger();
  const core = createFactoryCore({ github: github?.(fake) ?? fake, runner, ledger, clock }, { targets: defineTargetRepos([{ repo: REPO, autonomous: true }]) });
  fake.addCollaborator(REPO, COLLABORATOR);
  fake.setFile({ repo: REPO, ref: "main", path: ".factory/check.sh", content: "npm test" });
  fake.pushAsHuman({ repo: REPO, branch: "main", sha: "main-0" });
  /** The newest Run of `task` for `ticket`. */
  const latest = (ticket: number, task: string) => runner.started.filter((s) => s.ticket === ticket && s.task === task).at(-1)!;
  const finish = (ticket: number, task: string) => core.runFinished({ runId: latest(ticket, task).runId });
  return { clock, fake, runner, ledger, core, latest, finish };
}
type Factory = ReturnType<typeof factory>;

/** A way to a running Run, and the Run whose end is repeated. */
interface Scenario {
  readonly name: string;
  readonly setUp: (f: Factory) => Promise<void>;
  readonly ticket: number;
  readonly task: string;
}

const file = (f: Factory, ...tickets: number[]) => {
  for (const n of tickets) f.fake.fileTicket({ repo: REPO, number: n, title: `Ticket ${n}`, author: COLLABORATOR, at: f.clock.now(), labels: ["agent:implement"] });
};

const SCENARIOS: readonly Scenario[] = [
  {
    name: "an explore Run",
    ticket: 1,
    task: "explore",
    setUp: async (f) => {
      f.fake.fileTicket({ repo: REPO, number: 1, title: "Ticket 1", author: COLLABORATOR, at: f.clock.now() });
      await f.core.poll();
      f.runner.reportExplore(f.latest(1, "explore").runId, { findings: "An easy fix.", next: "implement" });
    },
  },
  { name: "an implement Run", ticket: 1, task: "implement", setUp: async (f) => (file(f, 1), void (await f.core.poll())) },
  {
    name: "a Verify Run",
    ticket: 1,
    task: "verify",
    setUp: async (f) => {
      file(f, 1);
      await f.core.poll();
      await f.finish(1, "implement");
    },
  },
  {
    name: "a review Run that merges",
    ticket: 1,
    task: "review",
    setUp: async (f) => {
      file(f, 1);
      await f.core.poll();
      await f.finish(1, "implement");
      await f.finish(1, "verify");
    },
  },
  {
    // Ticket 1's lane Verify merges it, and the lane moves on to Ticket 2, waiting behind it.
    name: "a merge lane's Verify Run",
    ticket: 1,
    task: "verify",
    setUp: async (f) => {
      file(f, 1, 2);
      await f.core.poll();
      for (const task of ["implement", "verify"]) for (const t of TICKETS) await f.finish(t, task);
      f.fake.pushAsHuman({ repo: REPO, branch: "main", sha: "main-1" }); // main moves after Verify
      for (const t of TICKETS) await f.finish(t, "review");
      expect(f.latest(1, "verify").triggers.some((t) => t.mergeLane)).toBe(true);
    },
  },
];

/** A factory set up for `scenario`, optionally with its GitHub wrapped to fail. */
async function ready(scenario: Scenario, github?: (fake: FakeGitHub) => GitHubPort) {
  const f = factory(github);
  await scenario.setUp(f);
  return f;
}

/** How many GitHub calls the scenario's runFinished makes when nothing fails. */
async function callsOf(scenario: Scenario): Promise<number> {
  let failing!: ReturnType<typeof failingAt>;
  const f = await ready(scenario, (fake) => (failing = failingAt(fake)).port);
  Object.assign(failing.state, { armed: true, at: Number.MAX_SAFE_INTEGER, calls: 0 });
  await f.finish(scenario.ticket, scenario.task);
  return failing.state.calls;
}

describe("repeating a runFinished that failed transiently (#31, ADR-0014)", () => {
  for (const scenario of SCENARIOS) {
    for (const when of ["before", "after"] as const) {
      it(`ends ${scenario.name} as if nothing failed, whichever GitHub call failed ${when} it landed`, async () => {
        const total = await callsOf(scenario);
        expect(total).toBeGreaterThan(0);
        const plain = await ready(scenario);
        await plain.finish(scenario.ticket, scenario.task);

        for (let at = 1; at <= total; at++) {
          let failing!: ReturnType<typeof failingAt>;
          const f = await ready(scenario, (fake) => (failing = failingAt(fake)).port);
          const finishedRun = f.latest(scenario.ticket, scenario.task).runId;
          Object.assign(failing.state, { armed: true, at, calls: 0, when });
          await expect(f.finish(scenario.ticket, scenario.task)).rejects.toBeInstanceOf(GitHubTransientError);
          const where = `${scenario.name}, call ${at} (${failing.state.failed}) failing ${when} it landed`;
          // Failed while starting the next Run, after this Run's own work was recorded: the repeat finds that Run's
          // Trigger claimed and starts nothing. The Run holds its slot, so the sweep reclaims and retries it (ADR-0012).
          // Or failed while the lane started the next PR's merge: the turn it took is held with no Run, and the sweep
          // frees it after the merge-turn timeout (ADR-0008).
          const nextStranded = (await f.ledger.getLedgerRecord(finishedRun))?.outcome !== undefined;
          await f.core.runFinished({ runId: finishedRun }); // the workflow's retry
          if (nextStranded) {
            f.clock.advance(MERGE_TURN_TIMEOUT_MS + 60_000);
            await f.core.sweep();
          }

          const started = (g: Factory) => g.runner.started.map((s) => `${s.task}#${s.ticket}`);
          expect(started(f), where).toEqual(started(plain));
          for (const branch of ["main", ...TICKETS.map((t) => `agent/${t}`)]) expect(f.fake.branchHead(REPO, branch), `${where}: ${branch}`).toBe(plain.fake.branchHead(REPO, branch));
          expect(f.fake.pullRequests.length, where).toBe(plain.fake.pullRequests.length);
          // Each Run's recorded outcome (the Ledger keeps the first). A Run the sweep reclaimed is left out.
          const outcomes = async (g: Factory) => {
            const recorded = await Promise.all(g.runner.started.map(async (s) => (await g.ledger.getLedgerRecord(s.runId))?.outcome));
            return recorded.map((o) => (o === "pr-updated" ? "pr-opened" : o)).filter((o) => o !== "heartbeat-lost");
          };
          expect(await outcomes(f), where).toEqual(await outcomes(plain));
          const running = async (g: Factory) => (await g.ledger.listRunning()).map((r) => `${r.run.task}#${r.run.ticket}`);
          expect(await running(f), where).toEqual(await running(plain));
          const lane = async (g: Factory) => (await g.ledger.listMergeLane(REPO)).map(({ entry, state }) => ({ entry, state }));
          if (`${failing.state.failed}:${when}` === "mergeBaseIntoBranch:after") {
            // The lane merged main into the next PR, but never heard: next time, it finds a commit on the branch review
            // never saw, so that PR leaves the lane for an ordinary Verify and review. Slower, never wrong.
            expect(await lane(f), where).toEqual([]);
            expect(f.latest(2, "verify").triggers.some((t) => t.mergeLane), where).toBe(false);
          } else expect(await lane(f), where).toEqual(await lane(plain));

          // What may differ: a repeated check run, review or comment, or a missing status comment.
          const distinct = (xs: readonly unknown[]) => [...new Set(xs.map((x) => JSON.stringify(x)))];
          expect(distinct(f.fake.reviews), where).toEqual(distinct(plain.fake.reviews));
          for (const head of new Set(plain.runner.started.flatMap((s) => (s.task === "verify" ? [s.headSha!] : [])))) {
            expect(distinct(f.fake.checkRuns(REPO, head)), where).toEqual(distinct(plain.fake.checkRuns(REPO, head)));
          }
          for (const ticket of TICKETS) {
            const comments = distinct(f.fake.ticketComments(REPO, ticket));
            const missing = distinct(plain.fake.ticketComments(REPO, ticket)).filter((c) => !comments.includes(c));
            // Only a status comment that follows a write a repeat sees as done: the PR it opened (the repeat finds the
            // PR), or main fast-forwarded (the repeat finds the commit on main). It is lost, never posted twice.
            expect(missing.every((c) => /opened a draft PR|The factory merged PR/.test(c)), where).toBe(true);
            if (missing.length > 0) expect(["openPullRequest:after", "fastForwardBranch:after", "commentOnTicket:before"], where).toContain(`${failing.state.failed}:${when}`);
          }
        }
      });
    }
  }
});
