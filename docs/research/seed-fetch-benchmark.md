# Benchmark: the seed fetch on large repositories

Measured 2026-12-09 for #42, from the code on `main` (8fe9462). Input to ADR-0020. Every number is marked **measured** (this benchmark), **code** (read from the source), **docs** (AWS, with a link) or **estimate** (my arithmetic on those).

## The answer

- **Today every Run fetches the repo's full history into an empty directory, to send the Runner a delta of under 1 MB.** For kubernetes/kubernetes that is 1.3 GB in 137 s for a 654 KB delta. For rust-lang/rust, 1.1 GB in 140 s for an 854 KB delta (measured).
- **It breaks the core Lambda at about 250 MB of pack.** /tmp is 512 MiB, or 537 MB (docs, the default; `infra/factory-stack.ts` sets none). A Run needs about 1.1 times the pack on disk, and a snapshot build about 2.1 times, because the full bundle sits next to the pack. django/django's snapshot build already needs 520 MB of the 537 (measured). Past about 1 GB of pack, git's memory passes the Lambda's 1,024 MB too: 1.5 GB for rust-lang/rust (measured).
- **The 5-minute timeout breaks well before that.** `startQueued` starts queued Runs one after another in one invocation (code), and each one fetches the full history again. At 1,024 MB a Lambda gets about 0.58 of a vCPU (docs), so django/django's 13.4 CPU-seconds of fetch take at least 23 s on Lambda. Ten starts in one invocation, the default cap, take about 4 minutes (estimate).
- **A kept bare repo per Lambda instance fixes the repeat cost, and it is cheap.** A warm fetch pulled 1.1 MB in 1.1 s for kubernetes/kubernetes, 23 commits behind, and 4.8 MB in 2.7 s for rust-lang/rust, 196 commits behind. The delta bundles were the same (measured). It needs /tmp raised to 10 GB, which costs a few cents a month (estimate, §4).
- **Blobless and shallow fetches cut the cold cost, but each Run still pays it, and shallow isn't safe on its own.** Blobless: 205 MB for kubernetes/kubernetes, 403 MB for rust-lang/rust. Shallow back to the snapshot's date: 50 MB and 53 MB, but on both repos the delta then held shallow boundary commits, whose parents the Runner may lack. Deepening fixed kubernetes/kubernetes after 304 MB more and failed on rust-lang/rust (measured).
- **Recommendation: keep a bare repo per Target repo in /tmp, and raise /tmp to 10 GB.** Both are built on this branch (ADR-0020). They don't make a cold fetch fit: a repo the size of rust-lang/rust still needs more memory, and a snapshot build of it doesn't fit the core Lambda at all (§5).

## 1. What fetchSeed does

`fetchSeed` (`src/adapters/github-app/github-app-adapter.ts`) runs in the core Lambda for every Run's start (`WorkflowRunner.start`) and every Runner snapshot build (`MicrovmSnapshots.build`) (code):

1. `git init --bare` in a new directory under /tmp.
2. `git ls-remote` for the Ticket's branch and `main`.
3. `git fetch` of both, with full history. Bundles can't be cut from a shallow repo safely, which is why.
4. `git bundle create` of both tips: all history for a snapshot build, or `^since` for a Run, where `since` is the snapshot's commit of main.
5. Read the bundle into memory, delete the directory. The Run uploads it to S3. A snapshot build zips it with the Runner image's files, in memory, and uploads that.

The Runner unbundles the delta onto the snapshot's checkout (`runner/image/prepare.sh`). Snapshots are rebuilt when main moves, at most every 30 minutes, and at least daily (`src/core/snapshots.ts`), so `since` is usually under a day old.

The core Lambda has 1,024 MB of memory, a 5-minute timeout and, before this branch, the default 512 MB of /tmp (`infra/factory-stack.ts`).

## 2. Method

`scripts/research/seed-fetch-benchmark.sh owner/name ...` reproduces those git steps over anonymous HTTPS and measures each one. It then tries three alternatives, each from an empty directory except the cache:

- **cache:** a bare repo that already holds main as of `since` (copied locally from the first fetch, not measured), then the fetch a warm instance would make, the delta bundle, and a fetch when nothing is new.
- **blobless:** `fetch --filter=blob:none`, then the delta bundle, first with lazy fetches turned off and then on.
- **shallow:** `fetch --shallow-since=<since's commit date>`, then `--deepen=50` until no shallow boundary commit is in the delta, at most 5 rounds, then the bundle.

`since` is main's first-parent commit 24 hours before its tip. That is older than a snapshot usually is, so the deltas here are on the large side. git ran with 2 pack threads, as a 1,024 MB Lambda reports 2 CPUs, with no system or global config and no hooks, in a new `mktemp` directory deleted at the end. Nothing from the repos was executed. The machine was an 18-core Apple laptop with git 2.54. Wall time includes the network, and CPU time (user + system) is the better guide to Lambda, which has a fraction of one vCPU. Peak memory is the largest git process's resident set, which includes pages of the pack git has mapped, so it overstates what git allocates. Raw rows: `docs/research/seed-fetch-benchmark.tsv`.

## 3. Results

Sizes in MB (10^6 bytes). "Disk" is the repo directory after the step.

**Today, every Run:**

| Repo | Objects | Full fetch | CPU | Received | Disk | Peak memory | Delta bundle (commits) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| expressjs/express | 33 k | 1.7 s | 0.7 s | 10 MB | 11 MB | 21 MB | 5 KB (3) |
| django/django | 430 k | 21 s | 13 s | 238 MB | 266 MB | 397 MB | 25 KB (6) |
| kubernetes/kubernetes | 1.7 M | 137 s | 101 s | 1,302 MB | 1,364 MB | 1,117 MB | 654 KB (23) |
| rust-lang/rust | 3.6 M | 140 s | 114 s | 1,079 MB | 1,206 MB | 1,533 MB | 854 KB (196) |

**Today, a snapshot build** (the full fetch above, then the full bundle):

| Repo | Full bundle | CPU | Bundle size | Disk at peak | Peak memory |
| --- | --- | --- | --- | --- | --- |
| expressjs/express | 0.1 s | 0.1 s | 10 MB | 21 MB | 31 MB |
| django/django | 1.4 s | 1.4 s | 238 MB | 520 MB | 496 MB |
| kubernetes/kubernetes | 7.7 s | 7.6 s | 1,302 MB | 2,681 MB | 1,916 MB |
| rust-lang/rust | 20.5 s | 20.3 s | 1,079 MB | 2,318 MB | 2,274 MB |

**The alternatives,** for a Run:

| Repo | Cache: warm fetch | Cache: nothing new | Blobless fetch | Blobless delta (lazy fetch) | Shallow fetch | Shallow safe? |
| --- | --- | --- | --- | --- | --- | --- |
| expressjs/express | 0.6 s, 5 KB | 0.5 s | 1.2 s, 3 MB | 0.5 s, 7 KB | 0.8 s, 0.2 MB | yes |
| django/django | 1.9 s, 0.2 MB | 0.5 s | 5.9 s, 42 MB | 0.8 s, 0.5 MB | 3.2 s, 12 MB | yes |
| kubernetes/kubernetes | 1.1 s, 1.1 MB | 0.5 s | 20 s, 205 MB | 1.8 s, 1.8 MB | 17 s, 50 MB | after one deepen: 86 s, 304 MB more |
| rust-lang/rust | 2.7 s, 4.8 MB | 0.5 s | 56 s, 403 MB | 3.8 s, 8 MB | 12 s, 53 MB | no: 11 boundary commits in the delta, and `--deepen` failed every round with `error in object: unshallow` |

What the alternatives showed:

- **The cache's delta bundles matched today's** to within 1%: 654,128 against 654,047 bytes for kubernetes/kubernetes, the difference being git's compression. A warm fetch's memory stayed under 200 MB.
- **A blobless repo can cut a bundle, but only by fetching blobs on demand.** With lazy fetches turned off, `bundle create` failed on every repo (`could not fetch ... from promisor remote`). With them on, it worked, one extra fetch per bundle. Its kubernetes/kubernetes bundle was 429 KB against today's 654 KB. I didn't check whether that bundle is complete, so treat blobless bundles as unverified.
- **A shallow fetch by date misses side branches.** A commit merged after `since` but written before it falls outside `--shallow-since`, and becomes a boundary commit in the delta. The Runner then gets a commit whose parent it may not have. The benchmark checks for this, and both large repos hit it.

## 4. Where today's approach breaks

Against the core Lambda's limits (`infra/factory-stack.ts`, and [Lambda memory and CPU](https://docs.aws.amazon.com/lambda/latest/dg/configuration-memory.html): 1,769 MB is one vCPU):

| Limit | Run | Snapshot build | First repo over it |
| --- | --- | --- | --- |
| /tmp 512 MiB (537 MB) | pack x 1.1 | pack x 2.1 | Run: a pack of about 480 MB. Build: about 250 MB, and django/django's 238 MB pack needs 520 MB, with 17 MB to spare (measured) |
| Memory 1,024 MB | git's peak, plus Node | git's peak, plus the bundle in Node's memory twice (the bytes, then the zip) | Run: rust-lang/rust, 1,533 MB. Build: django/django is at about 500 MB of git plus about 480 MB of buffers, at the limit (estimate) |
| Timeout 5 min | every Run started in the invocation | one build | At 0.58 vCPU, CPU time / 0.58 is a floor: 23 s a Run for django/django, 174 s for kubernetes/kubernetes, 197 s for rust-lang/rust (estimate). Ten django/django starts in one invocation take about 230 s |

So the fetch stops fitting at about the size of django/django for a snapshot build, at a repo like kubernetes/kubernetes for one Run, and at a handful of mid-size Runs started together. Every one of those Runs moves the full history over GitHub's network to send under 1 MB on.

**What the cache changes:** on a warm instance, every start after the first pulls only the new commits, so ten starts cost about one full fetch and nine 1–3 s fetches (measured, per fetch). /tmp has to hold the kept repos: 1.4 GB for kubernetes/kubernetes. 10 GB holds the 4 repos the cache keeps, of that size. Lambda bills /tmp above 512 MB at $0.0000000309 per GB-second ([pricing](https://aws.amazon.com/lambda/pricing/)). At about 100,000 core invocation-seconds a month, a poll a minute at about 2 s plus Runs, the extra 9.5 GB costs about $0.03 a month (estimate).

**What it doesn't change:** a cold instance still fetches everything once, so a repo still has to fit the memory and timeout once. Lambda recycles instances, so cold fetches keep happening, roughly once per instance per repo.

## 5. Recommendation

1. **Keep a bare repo per Target repo in /tmp** (built here, ADR-0020). Cheap, and it removes the repeat cost, which is the one that grows with Runs.
2. **Raise the core Lambda's /tmp to 10 GB** (built here). Without it the cache can't hold a repo whose pack is over about 480 MB, and a snapshot build of a repo a little larger than django/django fails today.
3. **Not built: move snapshot builds out of the core Lambda's memory.** A snapshot build needs the full bundle however the fetch is done, and holds it in memory twice. Streaming the bundle and the zip to S3 from disk would cut that to git's own peak. Past about 1 GB of pack, git's peak alone passes 1,024 MB, so repos like rust-lang/rust need more memory (3,008 MB, which also gives 1.7 vCPUs) or a build somewhere else, such as a MicroVM. This deserves its own Ticket.
4. **Not built: share the kept repo with `pushBundle`.** It fetches its prerequisites with `--depth=1` into a new directory, which is a full checkout's tree: about 12 MB for django/django and about 50 MB for the two large repos, judging by the shallow fetches (measured). Small next to the seed, but it is the same repeat cost.
5. **Don't use blobless or shallow fetches for seeds.** Blobless still moves every commit and tree on every cold fetch, and its bundles are unverified. Shallow needs a safety check and a deepen loop, which failed on rust-lang/rust.
