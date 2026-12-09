// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import type {
  BaseMergeResult,
  ChangedFile,
  ChangedFiles,
  Bundle,
  CheckConclusion,
  CheckRunReport,
  ClockPort,
  CommitComparison,
  ActivityListing,
  GitHubEvent,
  GitHubPort,
  PullRequest,
  PushResult,
  ReviewVerdict,
  TicketContent,
  TicketRef,
} from "../core/ports.js";

/**
 * A bundle as the fakes pass it around. A real bundle carries its commits, so git knows each one's parents; the fake
 * Runner says them instead, for the merge commits a rework Run makes when the base branch moved.
 */
export interface FakeBundle extends Bundle {
  readonly parents?: readonly string[];
}

interface FakeTicket extends TicketRef {
  readonly title: string;
  readonly body: string;
  readonly author: string;
}

export interface ObservedPush {
  readonly repo: string;
  readonly branch: string;
  readonly headSha: string;
  readonly fastForwardOnly: boolean;
  readonly accepted: boolean;
}

/** A fast-forward of a branch (such as `main`) by the factory's GitHub App, outside any Runner. */
export interface ObservedFastForward {
  readonly repo: string;
  readonly branch: string;
  readonly sha: string;
  readonly accepted: boolean;
  readonly app: "factory";
}

export interface ObservedPullRequest extends PullRequest {
  readonly repo: string;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  /** Closed (or merged by a human) on GitHub: `findPullRequest` no longer finds it, as it lists open PRs only. */
  readonly closed?: boolean;
}

/** A merge of a base branch into a PR's branch by the factory's GitHub App (ADR-0008). */
export interface ObservedBaseMerge {
  readonly repo: string;
  readonly branch: string;
  readonly base: string;
  readonly result: BaseMergeResult["status"];
}

export interface ObservedCheckRun {
  readonly repo: string;
  readonly headSha: string;
  readonly name: string;
  readonly conclusion: CheckConclusion;
  readonly summary: string;
  readonly app: "factory"; // the only writer the fake knows is the factory's GitHub App
}

export interface ObservedReview {
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly verdict: ReviewVerdict;
  readonly body: string;
}

/** The login GitHub records for writes made by the factory's GitHub App. */
export const FACTORY_APP_LOGIN = "software-factory[bot]";

/** The factory's GitHub App's slug, which GitHub reports on its check runs. */
export const FACTORY_APP_SLUG = "software-factory";

/** A check run another system posted, such as a GitHub Actions job (ADR-0019). */
export interface ExternalCheckRun {
  readonly repo: string;
  readonly headSha: string;
  readonly name: string;
  /** The slug of the App that posted it. */
  readonly app: string;
  readonly status: "pending" | "completed";
  readonly conclusion?: string;
  readonly url?: string;
}

/** The tree `main` had before any commit the fake knows about: whatever `setFile` put on `main`. */
const BASE_TREE = Symbol("base tree");
type TreeParent = string | typeof BASE_TREE;

/**
 * In-memory GitHub. Tests drive it like a collaborator would and read back what the factory wrote.
 * Commits form a graph (`#parents`), which decides fast-forwards and comparisons. A commit's files are its first
 * parent's plus whatever `defineCommit` says it changed; a commit the fake knows nothing more about changes nothing.
 */
export class FakeGitHub implements GitHubPort {
  readonly pushes: ObservedPush[] = [];
  readonly fastForwards: ObservedFastForward[] = [];
  readonly baseMerges: ObservedBaseMerge[] = [];
  readonly pullRequests: ObservedPullRequest[] = [];
  readonly reviews: ObservedReview[] = []; // posted by the factory's GitHub App
  readonly #tickets: FakeTicket[] = [];
  readonly #events: GitHubEvent[] = [];
  readonly #branches = new Map<string, string>();
  readonly #comments = new Map<string, string[]>();
  readonly #branchFiles = new Map<string, Map<string, string>>(); // repo:branch -> path -> content
  readonly #commits = new Map<string, { readonly parent: TreeParent; readonly files: ReadonlyMap<string, string | null> }>(); // repo@sha; null deletes
  readonly #checkRuns: ObservedCheckRun[] = [];
  readonly #externalCheckRuns: ExternalCheckRun[] = [];
  #ci: ((repo: string, sha: string) => readonly Omit<ExternalCheckRun, "repo" | "headSha">[]) | undefined;
  /** Every listCheckRuns request, for counting reads. */
  readonly checkRunReads: { readonly repo: string; readonly sha: string; readonly name: string }[] = [];
  readonly #prLabels = new Map<string, Set<string>>();
  readonly #labels = new Map<string, string[]>(); // "repo#ticket" -> labels currently on the Ticket
  readonly #parents = new Map<string, readonly string[]>(); // commit -> parent commits (none: a root, built on the base tree)
  readonly #collaborators = new Set<string>(); // "repo:user" with write access
  #nextEventId = 1;
  #listingLimit: number | undefined;
  #nextNumber = 1000;
  #nextMerge = 1;
  #beforeFastForward: (() => void) | undefined;
  readonly #refusals = new Map<"push" | "fastForward", string>();

  readonly #clock: ClockPort;

  /** `clock` timestamps activity the factory itself causes (its own comments and label writes). */
  constructor(clock: ClockPort = { now: () => new Date() }) {
    this.#clock = clock;
  }

  // --- test drivers ---

  /** Grants `user` write access to `repo`. Everyone else has at most read or triage access. */
  addCollaborator(repo: string, user: string): void {
    this.#collaborators.add(`${repo}:${user}`);
  }

  /**
   * Cuts any window with more than `max` events, as the GitHub App adapter cuts a backlog longer than its page limit
   * (#44): a read lists the window's oldest `max` events, and is complete only before the next one's time. Events
   * sharing that time are listed too, past the cut, as a cut adapter listing can list them.
   */
  limitListing(max: number | undefined): void {
    this.#listingLimit = max;
  }

  /** Takes `user`'s write access to `repo` away. */
  removeCollaborator(repo: string, user: string): void {
    this.#collaborators.delete(`${repo}:${user}`);
  }

  /**
   * Files a Ticket. Without `at`, it was filed long before any poll window. Like GitHub, a Ticket filed with `labels`
   * also gets a labeled event for each, by its author, and its opened event lists them.
   */
  fileTicket(t: { repo: string; number: number; title: string; body?: string; author: string; at?: Date; labels?: string[] }): void {
    const at = t.at ?? new Date(0);
    const labels = t.labels ?? [];
    this.#tickets.push({ repo: t.repo, ticket: t.number, title: t.title, body: t.body ?? "", author: t.author });
    this.#events.push({ kind: "opened", id: `evt-${this.#nextEventId++}`, repo: t.repo, ticket: t.number, author: t.author, at, ...(labels.length ? { labels } : {}) });
    for (const label of labels) this.label({ repo: t.repo, ticket: t.number, label, actor: t.author, at });
  }

  label(e: { repo: string; ticket: number; label: string; actor: string; at: Date }): void {
    this.#addLabel(e.repo, e.ticket, e.label);
    this.#events.push({ kind: "labeled", id: `evt-${this.#nextEventId++}`, ...e });
  }

  /** A human removes a label from a Ticket. Like GitHub's unlabeled event, it is not a Trigger, so no event is recorded. */
  unlabel(e: { repo: string; ticket: number; label: string }): void {
    const key = `${e.repo}#${e.ticket}`;
    this.#labels.set(key, (this.#labels.get(key) ?? []).filter((l) => l !== e.label));
  }

  /** Sets a file's content on a branch such as `main` or a PR branch. */
  setFile(f: { repo: string; ref: string; path: string; content: string }): void {
    const key = `${f.repo}:${f.ref}`;
    const files = this.#branchFiles.get(key) ?? new Map<string, string>();
    files.set(f.path, f.content);
    this.#branchFiles.set(key, files);
  }

  /**
   * Declares what commit `sha` contains: `files` changed on top of `parent` (default: `main` as it is now). A path
   * mapped to null is deleted.
   */
  defineCommit(c: { repo: string; sha: string; files: Record<string, string | null>; parent?: string }): void {
    const parent = c.parent ?? this.branchHead(c.repo, "main") ?? BASE_TREE;
    this.#commits.set(`${c.repo}@${c.sha}`, { parent, files: new Map(Object.entries(c.files)) });
  }

  /** GitHub refuses the next push or fast-forward for `reason` (branch protection, permissions), not because it moved. */
  refuseNext(kind: "push" | "fastForward", reason: string): void {
    this.#refusals.set(kind, reason);
  }

  /** Runs `hook` just before the next fast-forward is applied, e.g. to move the branch first (a lost race). */
  beforeNextFastForward(hook: () => void): void {
    this.#beforeFastForward = hook;
  }

  /**
   * Another system, such as GitHub Actions, posts or updates a check run on a commit. Like GitHub's `filter=latest`,
   * listCheckRuns returns only the newest run of each name from each App.
   */
  reportCheckRun(run: ExternalCheckRun): void {
    this.#externalCheckRuns.push({ ...run });
  }

  /**
   * CI that answers for every commit it has no reported run for: `ci(repo, sha)` gives the check runs it would have
   * posted by now. Undefined turns it off.
   */
  setCi(ci: ((repo: string, sha: string) => readonly Omit<ExternalCheckRun, "repo" | "headSha">[]) | undefined): void {
    this.#ci = ci;
  }

  /** A human comments on a Ticket. */
  comment(c: { repo: string; ticket: number; actor: string; body: string; at: Date }): void {
    this.#appendComment(c.repo, c.ticket, c.body);
    this.#events.push({ kind: "commented", id: `evt-${this.#nextEventId++}`, repo: c.repo, ticket: c.ticket, actor: c.actor, at: c.at });
  }

  /** A human (or a merge-queue rebase) pushes a commit on top of the branch's current tip. */
  pushAsHuman(p: { repo: string; branch: string; sha: string }): void {
    const head = this.branchHead(p.repo, p.branch);
    this.#parents.set(p.sha, head === undefined ? [] : [head]);
    this.#branches.set(`${p.repo}:${p.branch}`, p.sha);
  }

  /** A human closes a PR (or merges it themselves). */
  closePullRequest(req: { repo: string; number: number }): void {
    const i = this.pullRequests.findIndex((pr) => pr.repo === req.repo && pr.number === req.number);
    if (i < 0) throw new Error(`no PR ${req.repo}#${req.number}`);
    this.pullRequests[i] = { ...this.pullRequests[i]!, closed: true };
  }

  /** A human comments on a pull request. */
  commentOnPullRequest(c: { repo: string; pr: number; actor: string; body: string; at: Date }): void {
    const pr = this.pullRequests.find((p) => p.repo === c.repo && p.number === c.pr);
    if (!pr) throw new Error(`no PR ${c.repo}#${c.pr}`);
    this.#events.push({ kind: "pr-commented", id: `evt-${this.#nextEventId++}`, repo: c.repo, pr: c.pr, head: pr.head, actor: c.actor, body: c.body, at: c.at });
  }

  // --- observations ---

  checkRuns(repo: string, headSha: string): readonly ObservedCheckRun[] {
    return this.#checkRuns.filter((c) => c.repo === repo && c.headSha === headSha);
  }

  pullRequestLabels(repo: string, number: number): readonly string[] {
    return [...(this.#prLabels.get(`${repo}#${number}`) ?? [])];
  }

  /** Every commit reachable from the branch's tip, newest first. */
  branchHistory(repo: string, branch: string): readonly string[] {
    return this.#ancestry(this.branchHead(repo, branch));
  }

  branchHead(repo: string, branch: string): string | undefined {
    return this.#branches.get(`${repo}:${branch}`);
  }

  ticketLabels(repo: string, ticket: number): readonly string[] {
    return this.#labels.get(`${repo}#${ticket}`) ?? [];
  }

  ticketComments(repo: string, ticket: number): readonly string[] {
    return this.#comments.get(`${repo}#${ticket}`) ?? [];
  }

  // --- GitHubPort ---

  async listActivity(since: Date): Promise<ActivityListing> {
    const window = this.#events.filter((e) => e.at.getTime() >= since.getTime());
    const max = this.#listingLimit;
    if (max === undefined || window.length <= max) return { events: window };
    const oldest = [...window].sort((a, b) => a.at.getTime() - b.at.getTime());
    const cutAt = oldest[max]!.at;
    return { events: oldest.filter((e, i) => i < max || e.at.getTime() === cutAt.getTime()), cutAt };
  }

  async hasWriteAccess(req: { repo: string; user: string }): Promise<boolean> {
    return this.#collaborators.has(`${req.repo}:${req.user}`);
  }

  async pushBundle(req: { repo: string; branch: string; bundle: Bundle; fastForwardOnly: true }): Promise<PushResult> {
    // Like GitHub: a push is a fast-forward only if the branch's current tip is an ancestor of the pushed head.
    // There is no force option; a non-fast-forward push is always rejected.
    const refused = this.#takeRefusal("push");
    if (refused !== undefined) {
      this.pushes.push({ repo: req.repo, branch: req.branch, headSha: req.bundle.headSha, fastForwardOnly: req.fastForwardOnly, accepted: false });
      return { accepted: false, reason: refused };
    }
    const key = `${req.repo}:${req.branch}`;
    const current = this.#branches.get(key);
    const { baseSha, parents } = req.bundle as FakeBundle;
    this.#parents.set(req.bundle.headSha, parents ?? (baseSha === undefined ? [] : [baseSha]));
    const fastForward = current === undefined || this.#ancestry(req.bundle.headSha).includes(current);
    this.pushes.push({ repo: req.repo, branch: req.branch, headSha: req.bundle.headSha, fastForwardOnly: req.fastForwardOnly, accepted: fastForward });
    if (!fastForward) return { accepted: false, reason: "non-fast-forward" };
    this.#branches.set(key, req.bundle.headSha);
    return { accepted: true };
  }

  async fastForwardBranch(req: { repo: string; branch: string; sha: string }): Promise<PushResult> {
    if (!this.#parents.has(req.sha)) throw new Error(`no commit ${req.sha} in ${req.repo}`);
    const hook = this.#beforeFastForward;
    this.#beforeFastForward = undefined;
    hook?.();
    const refused = this.#takeRefusal("fastForward");
    if (refused !== undefined) {
      this.fastForwards.push({ repo: req.repo, branch: req.branch, sha: req.sha, accepted: false, app: "factory" });
      return { accepted: false, reason: refused };
    }
    // One atomic ref update, as on GitHub: accepted only if the branch's tip is an ancestor of `sha`. Never forced.
    const key = `${req.repo}:${req.branch}`;
    const current = this.#branches.get(key);
    const accepted = current === undefined || this.#ancestry(req.sha).includes(current);
    this.fastForwards.push({ repo: req.repo, branch: req.branch, sha: req.sha, accepted, app: "factory" });
    if (!accepted) return { accepted: false, reason: "non-fast-forward" };
    this.#branches.set(key, req.sha);
    return { accepted: true };
  }

  async mergeBaseIntoBranch(req: { repo: string; branch: string; base: string }): Promise<BaseMergeResult> {
    const result = this.#mergeBase(req);
    this.baseMerges.push({ ...req, result: result.status });
    return result;
  }

  /**
   * Like GitHub's merge API: a three-way merge of `base` into `branch` from their merge base. A path both sides changed
   * differently conflicts; otherwise a merge commit on top of the branch takes `base`'s changes.
   */
  #mergeBase(req: { repo: string; branch: string; base: string }): BaseMergeResult {
    const tip = this.branchHead(req.repo, req.branch);
    if (tip === undefined) throw new Error(`no branch ${req.branch} in ${req.repo}`);
    const baseTip = this.branchHead(req.repo, req.base);
    const ours = this.#ancestry(tip);
    if (baseTip === undefined || ours.includes(baseTip)) return { status: "up-to-date" };
    const theirs = this.#ancestry(baseTip);
    const mergeBase = ours.find((sha) => theirs.includes(sha));
    const original = this.#commitTree(req.repo, mergeBase ?? BASE_TREE);
    const branchTree = this.#commitTree(req.repo, tip);
    const baseTree = this.#commitTree(req.repo, baseTip);
    const changed = (tree: ReadonlyMap<string, string>) => [...new Set([...original.keys(), ...tree.keys()])].filter((p) => original.get(p) !== tree.get(p));
    const onBranch = new Set(changed(branchTree));
    const onBase = changed(baseTree);
    if (onBase.some((p) => onBranch.has(p) && branchTree.get(p) !== baseTree.get(p))) return { status: "conflict" };
    const sha = `merge-${this.#nextMerge++}`;
    this.#parents.set(sha, [tip, baseTip]);
    this.#commits.set(`${req.repo}@${sha}`, { parent: tip, files: new Map(onBase.map((p) => [p, baseTree.get(p) ?? null])) });
    this.#branches.set(`${req.repo}:${req.branch}`, sha);
    return { status: "merged", sha, parents: [tip, baseTip] };
  }

  #takeRefusal(kind: "push" | "fastForward"): string | undefined {
    const reason = this.#refusals.get(kind);
    this.#refusals.delete(kind);
    return reason;
  }

  async compareCommits(req: { repo: string; base: string; head: string }): Promise<CommitComparison> {
    const baseSha = this.#branches.get(`${req.repo}:${req.base}`) ?? (this.#parents.has(req.base) ? req.base : undefined);
    if (baseSha === undefined) throw new Error(`no ref ${req.base} in ${req.repo}`);
    if (!this.#parents.has(req.head)) throw new Error(`no commit ${req.head} in ${req.repo}`);
    if (baseSha === req.head) return { status: "identical", baseSha };
    if (this.#ancestry(req.head).includes(baseSha)) return { status: "ahead", baseSha };
    if (this.#ancestry(baseSha).includes(req.head)) return { status: "behind", baseSha };
    return { status: "diverged", baseSha };
  }

  async markPullRequestReady(req: { repo: string; number: number }): Promise<void> {
    const i = this.pullRequests.findIndex((pr) => pr.repo === req.repo && pr.number === req.number);
    if (i < 0) throw new Error(`no PR ${req.repo}#${req.number}`);
    this.pullRequests[i] = { ...this.pullRequests[i]!, draft: false };
  }

  async findPullRequest(req: { repo: string; head: string }): Promise<PullRequest | undefined> {
    const pr = this.pullRequests.find((p) => p.repo === req.repo && p.head === req.head && !p.closed);
    return pr && { number: pr.number, url: pr.url };
  }

  async openPullRequest(req: { repo: string; head: string; base: string; title: string; body: string; draft: boolean }): Promise<PullRequest> {
    const number = this.#nextNumber++;
    const pr: ObservedPullRequest = { ...req, number, url: `https://github.com/${req.repo}/pull/${number}` };
    this.pullRequests.push(pr);
    return { number: pr.number, url: pr.url };
  }

  async commentOnTicket(req: TicketRef & { body: string }): Promise<void> {
    // Like GitHub, the App's own comment shows up as activity on the next poll.
    this.#appendComment(req.repo, req.ticket, req.body);
    this.#events.push({ kind: "commented", id: `evt-${this.#nextEventId++}`, repo: req.repo, ticket: req.ticket, actor: FACTORY_APP_LOGIN, at: this.#clock.now() });
  }

  #appendComment(repo: string, ticket: number, body: string): void {
    const key = `${repo}#${ticket}`;
    this.#comments.set(key, [...(this.#comments.get(key) ?? []), body]);
  }

  async postPullRequestReview(req: { repo: string; number: number; headSha: string; verdict: ReviewVerdict; body: string }): Promise<void> {
    if (!this.pullRequests.some((pr) => pr.repo === req.repo && pr.number === req.number)) throw new Error(`no PR ${req.repo}#${req.number}`);
    this.reviews.push({ ...req });
  }

  async labelTicket(req: TicketRef & { label: string }): Promise<void> {
    // Like GitHub, the App's own label write shows up as activity on the next poll, but only if the Ticket didn't
    // already have the label: GitHub records no event for re-adding a label that is already there.
    if (!this.#addLabel(req.repo, req.ticket, req.label)) return;
    this.#events.push({ kind: "labeled", id: `evt-${this.#nextEventId++}`, repo: req.repo, ticket: req.ticket, label: req.label, actor: FACTORY_APP_LOGIN, at: this.#clock.now() });
  }

  /** Adds a label to a Ticket. Returns false if the Ticket already had it. */
  #addLabel(repo: string, ticket: number, label: string): boolean {
    const key = `${repo}#${ticket}`;
    const labels = this.#labels.get(key) ?? [];
    if (labels.includes(label)) return false;
    this.#labels.set(key, [...labels, label]);
    return true;
  }

  async readTicket(req: TicketRef): Promise<TicketContent | undefined> {
    const t = this.#tickets.find((x) => x.repo === req.repo && x.ticket === req.ticket);
    return t && { title: t.title, body: t.body };
  }

  async readFile(req: { repo: string; ref: string; path: string }): Promise<string | undefined> {
    return this.#tree(req.repo, req.ref).get(req.path);
  }

  /**
   * Like GitHub's compare (`base...head`): what `head` changed since its merge base with `base`, so changes `base` made
   * since are left out. Always complete. It sees no renames: a moved file is a removal and an addition.
   */
  async changedFiles(req: { repo: string; base: string; head: string }): Promise<ChangedFiles> {
    const sha = (ref: string) => this.#branches.get(`${req.repo}:${ref}`) ?? ref;
    const theirs = this.#ancestry(sha(req.base));
    const mergeBase = this.#ancestry(sha(req.head)).find((c) => theirs.includes(c));
    const base = mergeBase === undefined ? this.#tree(req.repo, req.base) : this.#commitTree(req.repo, mergeBase);
    const head = this.#tree(req.repo, req.head);
    const paths = [...new Set([...base.keys(), ...head.keys()])].filter((p) => base.get(p) !== head.get(p)).sort();
    const files = paths.map((path): ChangedFile => {
      const before = base.get(path);
      const after = head.get(path);
      if (after === undefined) return { path, status: "removed", addedLines: [] };
      return { path, status: before === undefined ? "added" : "modified", addedLines: addedLines(before ?? "", after) };
    });
    return { files, complete: true };
  }

  async postCheckRun(req: { repo: string; headSha: string; name: string; conclusion: CheckConclusion; summary: string }): Promise<void> {
    this.#checkRuns.push({ ...req, app: "factory" });
  }

  async listCheckRuns(req: { repo: string; sha: string; name: string }): Promise<readonly CheckRunReport[]> {
    this.checkRunReads.push({ ...req });
    const factory = this.#checkRuns
      .filter((c) => c.repo === req.repo && c.headSha === req.sha && c.name === req.name)
      .map((c): ExternalCheckRun => ({ repo: c.repo, headSha: c.headSha, name: c.name, app: FACTORY_APP_SLUG, status: "completed", conclusion: c.conclusion }));
    const reported = this.#externalCheckRuns.filter((c) => c.repo === req.repo && c.headSha === req.sha && c.name === req.name);
    const ci = reported.length > 0 ? [] : (this.#ci?.(req.repo, req.sha) ?? []).filter((c) => c.name === req.name).map((c) => ({ ...c, repo: req.repo, headSha: req.sha }));
    // The newest of each name per App, as GitHub's filter=latest lists them.
    const latest = new Map<string, ExternalCheckRun>();
    for (const c of [...factory, ...reported, ...ci]) latest.set(c.app, c);
    return [...latest.values()].map((c) => ({
      name: c.name,
      app: c.app,
      status: c.status,
      ...(c.conclusion === undefined ? {} : { conclusion: c.conclusion }),
      ...(c.url === undefined ? {} : { url: c.url }),
    }));
  }

  async labelPullRequest(req: { repo: string; number: number; label: string }): Promise<void> {
    if (!this.pullRequests.some((pr) => pr.repo === req.repo && pr.number === req.number)) throw new Error(`no PR ${req.repo}#${req.number}`);
    const key = `${req.repo}#${req.number}`;
    this.#prLabels.set(key, new Set([...(this.#prLabels.get(key) ?? []), req.label])); // adding a label is idempotent, as on GitHub
  }

  /** The full file tree at `ref`: a known commit's tree, a branch's tip's tree, or the files `setFile` put there. */
  #tree(repo: string, ref: string): ReadonlyMap<string, string> {
    if (this.#knows(repo, ref)) return this.#commitTree(repo, ref);
    const head = this.#branches.get(`${repo}:${ref}`);
    if (head !== undefined && this.#knows(repo, head)) return this.#commitTree(repo, head);
    return this.#branchFiles.get(`${repo}:${ref}`) ?? new Map();
  }

  #knows(repo: string, sha: string): boolean {
    return this.#commits.has(`${repo}@${sha}`) || this.#parents.has(sha);
  }

  /** A commit's tree: its first parent's plus the files it was defined to change. Roots sit on the base tree. */
  #commitTree(repo: string, ref: TreeParent): ReadonlyMap<string, string> {
    if (ref === BASE_TREE) return this.#branchFiles.get(`${repo}:main`) ?? new Map();
    const commit = this.#commits.get(`${repo}@${ref}`);
    if (commit) {
      const tree = new Map(this.#commitTree(repo, commit.parent));
      for (const [path, content] of commit.files) {
        if (content === null) tree.delete(path);
        else tree.set(path, content);
      }
      return tree;
    }
    const first = this.#parents.get(ref)?.[0];
    return this.#commitTree(repo, first ?? BASE_TREE);
  }

  /** `sha` and every commit reachable from it, newest first (breadth first over all parents). */
  #ancestry(sha: string | undefined): string[] {
    if (sha === undefined) return [];
    const seen = [sha];
    for (let i = 0; i < seen.length; i++) {
      for (const p of this.#parents.get(seen[i]!) ?? []) if (!seen.includes(p)) seen.push(p);
    }
    return seen;
  }
}

/** The lines `after` has that `before` doesn't, counting repeats, as a diff's `+` lines would show them. */
function addedLines(before: string, after: string): string[] {
  const remaining = new Map<string, number>();
  for (const line of before.split("\n")) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  return after.split("\n").filter((line) => {
    const n = remaining.get(line) ?? 0;
    if (n > 0) remaining.set(line, n - 1);
    return n === 0;
  });
}
