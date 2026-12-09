# Installation tokens are cached per Lambda instance, until shortly before they expire

ADR-0001 relies on GitHub App installation tokens being short-lived and narrowly scoped. The core Lambda used to mint a new token for every port step, and look up the App's installation for every mint. GitHub limits an App to about 2,000 token requests an hour, and doesn't say whether installation tokens count. A merged Ticket takes about 10 write steps plus reads, so at about 15 concurrent Runs the factory could reach that limit. Each lookup is also one more network call that can fail: in load test a3, a transient `fetch failed` in the installation lookup failed a finished Run (#31).

Now `InstallationTokens` (`src/adapters/github-app/installation-tokens.ts`) lives at module scope in the core Lambda, so a warm instance keeps its cache across invocations (#26).

- **A token is cached per repo and permission set**, and reused until 5 minutes before it expires. Expiry is GitHub's `expires_at`, capped at 1 hour from the request. Scopes are never merged to save mints, so no token covers more than one step needs.
- **Concurrent callers share one mint.** A failed mint, or a failed private-key load from Secrets Manager, is not cached.
- **The installation ID is cached per repo.** If a mint with a cached ID gets a 401 or 404, the ID is dropped, looked up again, and the mint retried once.
- **A 401 on a step drops its token**, and the step is resent once with a new token. Git push and fetch do the same when git's error text shows an auth failure. A push that already landed is caught by the existing ls-remote check. A 404 is never retried, because steps use it to mean "not found".

## Consequences

- A token now sits in a warm Lambda instance's memory for up to about 55 minutes, instead of one step. It is still minted outside the Runner, scoped to one repo and a fixed permission set, and never logged. The Runner never sees it.
- Mints and installation lookups drop from one per step to about one per repo and permission set per hour per Lambda instance.
- A token revoked or rotated early (for example, after the App's permissions change) fails one request with a 401, which then mints a new token.

## Considered Options

- **One token per invocation, dropped at the end:** this is what #26 first proposed. It saves less, because a warm instance mints again on every invocation, and it isn't safer: a token's lifetime is set by GitHub, not by when the factory stops using it.
- **A token cache in the Ledger or Secrets Manager, shared across instances:** fewer mints still, but it writes tokens to durable storage, which is a bigger exposure than process memory for a small saving.
