# Seed fetches reuse a kept bare repo per Lambda instance

Every Run's `fetchSeed` used to fetch the Target repo's full history into a new directory in the core Lambda, then cut a bundle that is only a delta against the Runner snapshot's commit. The benchmark in `docs/research/seed-fetch-benchmark.md` (#42) measured that fetch at 1.2 GB on disk and 1.5 GB of git memory for rust-lang/rust, past the core Lambda's 512 MB of /tmp and 1,024 MB of memory, while the delta it produced was under 1 MB. `startQueued` starts Runs one after another inside one invocation, so several such fetches also share one 5-minute timeout.

Now a `SeedCache` (`src/adapters/github-app/seed-cache.ts`) lives at module scope in the core Lambda, like InstallationTokens (ADR-0013) and the ListingCache. It keeps one bare repo per Target repo in /tmp, and the core Lambda's /tmp is raised to 10 GB.

- **A warm fetch pulls only what is new.** The kept repo's two refs are the commits it tells GitHub it has. For rust-lang/rust, 196 commits behind, that was 3 MB in 1.8 s instead of 1.2 GB in 137 s.
- **The seed is the same as before.** The tips are what this fetch wrote, the bundle names only the two seed refs, and `since` is a delta base only if one of the fetched tips reaches it. A new directory used to answer that by holding `since` at all; a kept one may hold old commits, so reachability decides.
- **One repo per directory, one use at a time.** Directories are named by a hash of the repo, so one repo's objects can never reach another repo's seed. Uses of one repo are chained. Lambda already runs one request per instance, and `startQueued` awaits each start, so the chain is a guard, not a hot path.
- **A damaged repo is wiped and fetched from nothing, once.** Any failure but an auth failure or an unreachable GitHub wipes the kept repo, evicts the other idle repos to make room, and fetches again cold. A fetch killed by the Lambda's timeout costs one full fetch, never a wrong seed.
- **The cache holds no token.** git still gets the token per process through its environment. The kept repo has no remote config.
- **It stays bounded.** At most 4 repos, least recently used evicted first. Every fetch keeps its pack and git's own gc is off; past 16 packs the small ones are combined with `git repack --geometric=2`, which leaves the big pack alone.

## Consequences

- A cold instance still pays a full fetch. The cache removes the repeat cost, not the first one, so a repo still has to fit the core Lambda's memory and timeout once. rust-lang/rust and larger don't (see the research doc).
- /tmp now outlives an invocation and holds private repo contents for as long as the instance lives, as the Lambda's memory already holds tokens. It is the core Lambda's own storage, not shared with any other function.
- 10 GB of /tmp is billed per GB-second above 512 MB: a few cents a month at the core's invocation time.

## Considered Options

- **Blobless fetch (`--filter=blob:none`):** a third of the full fetch for rust-lang/rust, and `git bundle create` works by fetching the new commits' blobs on demand. It still pulls every commit and tree on every Run (400 MB for rust-lang/rust), so it shrinks the problem without removing it.
- **Shallow fetch back to the snapshot's date, deepened until the delta is safe:** the smallest cold fetch. It needs a check that no shallow boundary commit lands in the bundle, whose parents the Runner might lack, and a deepen loop when one does. More moving parts than the cache, for a cost the cache already removes on warm instances.
- **A shared cache in S3 or EFS:** warm across instances, but it moves private repo contents to durable storage and adds a network mount or a download as large as the fetch it saves.
