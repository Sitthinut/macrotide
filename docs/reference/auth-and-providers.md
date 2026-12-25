# Authentication & AI providers

Reference for how sign-in and the AI provider work. For the *why*
(secure-by-default), see [design principles](../explanation/design-principles.md)
and [SECURITY.md](../../SECURITY.md). To *set it up*, see
[local development](../how-to/local-development.md) (dev) and
[deploy](../how-to/deploy.md) (shared deployment). Every env var named below is
defined in the canonical
[configuration.md § Environment variables](./configuration.md#environment-variables) table.

## Defaults

| Toggle | Env var | Default | Effect |
| --- | --- | --- | --- |
| Passkey auth | `AUTH_DISABLED=1` to opt out | required | Bounces visitors to `/login` until a passkey login. |
| Demo button | (always on) | available | Anyone can spin up an isolated in-memory SQLite, capped at 10 chat turns. |
| AI key | `OPENROUTER_API_KEY` | unset | Without it, chat returns a friendly stub message; rest of the app works. |

## Sign-in methods

Passkeys and OAuth are **peer** methods — a user signs up with either and can add
the other later. The `/login` screen shows:

- **Continue with Google** — env-gated (hidden unless its keys are set). Creates
  a verified account for new users, or signs in returning ones.
- **Continue with passkey** — sign in with a passkey on this device.
- **Create account** (a quiet text link) — registers a passkey. Collects **only a
  name** (no email), guarded by a **Turnstile** gate when configured.
- **Try the demo** — spins an isolated, in-memory SQLite with capped chat.

Setup commands live in [local development](../how-to/local-development.md) and
[deploy](../how-to/deploy.md).

### Emailless passkey accounts

A passkey signup claims **no email**. Because better-auth's `user` row needs a
unique address, the account is minted with a synthetic, non-deliverable
placeholder (`<uuid>@passkey.invalid`) that is never shown in the UI. If the
account later links an OAuth provider, the provider's verified email is **adopted**
onto the row (and `emailVerified` set), so it becomes a fully-identified account.
This is what makes account-takeover and email-squatting impossible: no signup
path ever lets someone claim an address they haven't proven. Full rationale:
[ADR 0001](../explanation/decisions/0001-account-model-passkey-and-oauth.md).

### Adding / changing methods (Account settings)

- **Edit your name** inline from the Profile card.
- **passkey → add OAuth:** Account → **Link** a provider. The account email then
  mirrors that provider's verified address. If linking fails or is cancelled, you
  return to Account with the reason.
- **OAuth → add passkey:** the post-sign-in prompt (shown once, only if you have
  no passkey yet), or Account → register a passkey.
- **Unlink / revoke:** providers and passkeys can be removed, but at least one
  *usable* sign-in method is always kept (you can't revoke your last passkey or
  unlink your last provider if it would lock you out — enforced in the UI *and*
  server-side; a refusal says why). Unlinking your **last** provider clears
  the account email back to emailless, and Account shows the change right away.
  A removed passkey can't sign in again — its server credential is gone.
- **Ended up with two accounts** (signed up separately with each method)? They
  don't auto-merge; add a passkey to the OAuth account and abandon the spare.
  (Deleting the spare account is [planned](https://github.com/Sitthinut/macrotide/issues/105).)

### Linking & takeover hardening

- Linking is **explicit and session-scoped**: `authClient.linkSocial()` links a
  provider into the *caller's own* account — never a match-by-email merge into a
  stranger's.
- Implicit (sign-in) linking is guarded so it only ever merges onto an
  **already-verified** account, and only from a provider that asserts a verified
  email — no `trustedProviders` bypass, and better-auth's
  `requireLocalEmailVerified` blocks any merge onto an unverified row. Passkey
  accounts, with their placeholder email, match nothing and can't be touched
  implicitly. (With Google the only provider, this is the takeover guard on a
  Google sign-in that matches an existing account.)
- A social sign-in that *can't* be linked dead-ends to `/login?error=…` with
  friendly copy, never a shared account.

### How passkeys work here

- Created via `@better-auth/passkey` plugin (WebAuthn / Web Credentials API).
- One device = one passkey. To use the app on phone + laptop, register from each device (or sync via iCloud Keychain / 1Password).
- Stored as a `passkey` row in the same SQLite as app data, with `publicKey` + `credentialID` + `counter` columns. We never see the private key — it lives on the device's secure enclave.
- Email/password exists only as a hidden bootstrap: passkey signup creates the `user` row via it with a random, unknowable password and no password sign-in UI, then registers the passkey. It's never a usable login. Magic-link email is on the roadmap (needs a transactional sender).

## OAuth server for MCP clients

Macrotide is also an OAuth 2.1 authorization server, so a user's own agents
(Claude, Claude Code, Codex) can connect to the MCP endpoint with that user's
sign-in. better-auth's `jwt` plugin holds the signing keys (`/api/auth/jwks`);
`mcp` (built on `@better-auth/oauth-provider`) issues tokens bound to
`<PUBLIC_APP_URL>/mcp`; `cimd` registers clients by Client ID Metadata
Document. Open dynamic registration and the client-credentials grant are off, the
client-admin endpoints refuse every caller (`clientPrivileges`), and the JWT
plugin's session-to-token `/api/auth/token` is disabled. These plugins load only
when `PUBLIC_APP_URL` is HTTPS (or localhost); otherwise connected apps are off. Access tokens
live 15 minutes; refresh tokens 30 days from last use, rotating. Apps that can't
sign in through a browser use API keys instead. Scopes: `macrotide:read`, and
`macrotide:write` only when the user ticks "Also let it make changes" on the consent
screen (or creates a key that can change data). No new env vars: the resource and
issuer derive from `PUBLIC_APP_URL`. Full detail: [mcp.md](./mcp.md).

## AI provider — OpenRouter

`/api/chat` resolves the model based on whether the request carries a demo cookie:

```text
                    demo cookie?
                  /              \
                yes               no
                 |                 |
   resolveDemoProvider()   resolveOwnerProvider()
   DEMO_OPENROUTER_API_KEY OPENROUTER_API_KEY
   defaults: openrouter/free   defaults: openrouter/auto
   capped at 10 turns      no cap, rate-limited
```

### Why one provider

OpenRouter proxies every major model behind one API:

- Anthropic Claude · OpenAI GPT · Google Gemini · Meta Llama · Mistral · DeepSeek · Qwen · ...
- One key, one billing surface, one set of telemetry.
- Zero-cost router (`openrouter/free`) covers demo use without billing.
- Pay per-token credit; load up via the OpenRouter dashboard.

If you want a specific model, set `TRUSTED_TIER_MODELS` to any id from [openrouter.ai/models](https://openrouter.ai/models). It's a comma-separated fallback chain — the first model is tried first, and the next one is used if the previous fails. The default `openrouter/auto` lets OpenRouter pick the best model per prompt. `TRUSTED_TIER_MODELS` also serves `tier='trusted'` users.

### Tier model selection + spend caps

A `tier='public'` user's chat model comes from its **own** `PUBLIC_TIER_MODELS` var
(default `openrouter/free`), never from `TRUSTED_TIER_MODELS` — so a trusted-chain change
can't widen public access. To lift public-tier quality, point it at a cheap paid
model:

```sh
PUBLIC_TIER_MODELS=google/gemini-2.5-flash
```

Public-tier spend is bounded by two caps, checked before each request (either
tripping blocks the turn, both reset at UTC midnight):

- **Token cap** — `DAILY_TOKEN_BUDGET_PUBLIC` (default 20k tokens/day). Always on.
- **Cost cap** — `DAILY_CENTS_BUDGET_PUBLIC` (US cents/day). **Off unless set**; the
  right bound for a paid model with asymmetric in/out pricing. The per-turn cost
  estimate reads `MODEL_PRICES` (USD/Mtok), so set that to match `PUBLIC_TIER_MODELS`.

Owner / `AUTH_DISABLED` mode is never metered. Full var table:
[configuration.md § Quotas + tier gating](./configuration.md#quotas--tier-gating).

### Account-level spend guard

The per-user caps above bound a single user. A separate, server-run probe
([`scripts/check-openrouter-budget.ts`](../../scripts/check-openrouter-budget.ts))
watches the **whole account's** OpenRouter spend against the key's monthly limit —
read live from `GET /api/v1/key`, so the cap lives only in the OpenRouter dashboard
and never drifts into the repo. It warns as spend nears the limit, before the 403
that would otherwise break all chat with no warning. Set the key's monthly limit in
the OpenRouter dashboard; spend thresholds are CLI flags on the server job. The
read is retried on a transient hiccup so a momentary blip doesn't false-alarm. An
optional `OPENROUTER_BUDGET_HEARTBEAT_URL` does double duty: on a warn or critical
reading the probe POSTs a one-line spend summary to the URL's `/fail` sub-path so
the monitor raises a threshold alert, and on healthy/warn it pings the base URL as
a dead-man liveness signal. It withholds the ping on critical and indeterminate, so
a critical alert stays a sustained incident and a persistently unreadable API
surfaces via the dead-man. The job unit + monitor wiring are server-side ops.

### In-chat vision

On an image-bearing chat turn the chat driver stays on the turn (it can't see
pixels) and reads the image by calling the Advisor's `examine_image` tool, which
runs its **own** `VISION_CHAT_MODELS` (default
`google/gemini-2.5-flash-lite,google/gemini-3.1-flash-lite`), not the text
chains — for the same reason `PUBLIC_TIER_MODELS` is separate: public-tier vision
derives from a dedicated var and can't widen `TRUSTED_TIER_MODELS`/`PUBLIC_TIER_MODELS`.
Owner, trusted, and public all use it; public-tier image turns stay bounded by the
same daily token + optional cents caps above. A chart/factsheet the user is
reasoning about can escalate to a stronger `VISION_CHAT_ESCALATE_MODELS` (owner/
trusted only, unset by default). Set `VISION_CHAT_MODELS=off` to
disable inline chat vision entirely (image turns then get a stub pointing at the
Add-holdings importer). Demo image upload is **off** unless `DEMO_VISION` is set,
and when on uses the demo key, bounded by the 10-turn demo cap. Attached images
are sent to the vision provider to answer the turn and cached only in the user's
browser for the session — never stored on the server (see [SECURITY.md](../../SECURITY.md)).

The public, demo, and ancillary (title/extract) paths also send
`reasoning: { effort: "none" }` so a reasoning-capable model the router picks
doesn't spend hidden chain-of-thought (billed at the output rate, ~8–29s/turn
vs ~2s) on a turn that doesn't need it. Owner/trusted keep their model-default
reasoning. Rationale + the when-to-reason policy:
[inference-strategy.md § Reasoning-token policy](../explanation/inference-strategy.md).

### Demo provider isolation

Demo chat is routed through `DEMO_OPENROUTER_API_KEY`. If unset, it falls back to `OPENROUTER_API_KEY` — that's fine when paired with the `openrouter/free` default model (zero-cost, no billing impact). For stricter isolation, create a second OpenRouter account with prepaid limits and use a separate key.

The `openrouter/free` router picks among ~25 free-tier models per request (volunteer GPUs; subject to OpenRouter's rate limits). For a pinned free model:

```sh
DEMO_TIER_MODELS=meta-llama/llama-3.3-70b-instruct:free
```

## Market data providers (indices / FX / stocks)

Markets-screen indicators and any `market`-sourced holding resolve through a
provider chain, tried preferred → fallback. Each provider only matches the
symbols it actually serves, and the keyed ones **drop out of the chain entirely
when their env var is unset** — so the app degrades gracefully from real index
levels → ETF proxy → keyless Yahoo with no config:

```text
FMP (keyed, REAL US indices)
  → EODHD (keyed, REAL global indices + Thai SET)
    → Twelve Data (keyed, ETF proxies)
      → Frankfurter (keyless, FX only)
        → Yahoo (keyless)
```

Every upstream fetch is bounded by a 10-second timeout
(`lib/market/providers/http.ts`), so a hung provider throws and the chain moves on
rather than stalling the request or the Advisor tool waiting on it.

| Provider | Env var | Free tier | Serves |
| --- | --- | --- | --- |
| FMP (Financial Modeling Prep) | `FMP_API_KEY` | ≈ 250 req/day | REAL US index levels — `^GSPC` (S&P 500), `^NDX` (Nasdaq-100), `^DJI` (Dow) |
| EODHD (EOD Historical Data) | `EODHD_API_KEY` | ≈ 20 req/day | REAL global index levels via `{CODE}.INDX` — incl. Nikkei (`N225.INDX`) and the Thai SET (`SET.INDX`) that FMP's free tier lacks |
| Twelve Data | `TWELVE_DATA_API_KEY` | ≈ 800 req/day | ETF proxies (SPY/QQQ/DIA/THD/…) for index symbols not on a free real-index plan, **and** arbitrary US stocks/ETFs (AAPL, VOO) |
| Alpaca | `ALPACA_API_KEY_ID` + `ALPACA_API_SECRET_KEY` | ≈ 200 req/min | keyed fallback for arbitrary US stocks/ETFs (IEX daily bars, 7+ yr); datacenter-safe, no card/KYC, no personal-use clause; used after Twelve Data. Equity-shaped tickers only (skips caret indices + FX pairs) |
| OpenFIGI | `OPENFIGI_API_KEY` (optional) | 25/min anon, 25/6s keyed | ticker → composite **FIGI** (rename-persistent US security id, MIT-licensed). Anchors a US holding so a renamed ticker still resolves; enriches `us_securities.figi` nightly. Works keyless |
| Frankfurter | (none) | unmetered | FX only (USD/THB), ECB-backed; works with no key and no datacenter-IP block |
| Yahoo | (none) | — | keyless fallback; hard-429s datacenter IPs, hence the keyed providers above |

With **no keys** the chain is exactly Frankfurter (FX) → Yahoo; with **only**
Twelve Data set you get the prior ETF-proxy behaviour. MSCI ACWI has no free
real-index source and intentionally stays an ETF proxy (`ACWI`); gold stays the
`XAU/USD` spot commodity, not an index. Every var above is defined in the
canonical [configuration.md § Environment variables](./configuration.md#environment-variables)
table.

The same Frankfurter FX series doubles as the conversion source for the
portfolio value/return chart: a holding's native currency is inferred from its
routing key ([lib/market/currency.ts](../../lib/market/currency.ts)) and its
value is converted to the base currency (THB) at each date's USD/THB — or cross
— rate ([lib/market/fx.ts](../../lib/market/fx.ts)) before holdings in different
currencies are summed.

### Benchmark total-return series (`benchmark_tr`)

Portfolio-vs-benchmark comparison reads a separate **total-return** chain under
its own source value, `benchmark_tr` — deliberately *not* in `QUOTE_SOURCES`, so
it can never become a holdable asset class. It only namespaces the cache rows
(`benchmark_tr:ACWI`) and routes one provider:

| Provider | Env var | Free tier | Serves |
| --- | --- | --- | --- |
| Twelve Data (adjusted) | `TWELVE_DATA_API_KEY` | ≈ 800 req/day | Tracking-ETF **adjusted close** via `adjust=all` (dividends + splits) — the total-return proxy, ~20y deep (5000 daily points back to ~2006) |

It is the **sole** `benchmark_tr` provider: EODHD's `adjusted_close` works but its
free tier caps history at ~1 year (a shallow series the depth-aware cache would
wrongly record as `max`), and keyless Yahoo 429s the datacenter IP — neither is a
usable fallback for a *deep* backfill. With no Twelve Data key the chain is empty
and `getCachedSeries` fails cleanly rather than caching a shallow series. The
curated proxy set (global / US / developed-ex-US / EM, plus a Thai proxy) lives in
[lib/market/benchmark-options.ts](../../lib/market/benchmark-options.ts) and is
warmed by `jobs:prewarm-benchmark`. All proxies are USD ETFs, so consumers compare
on **% return** (rebased), never absolute level.

### Cache freshness

`getCachedSeries` ([lib/market/cache.ts](../../lib/market/cache.ts)) serves a
symbol's daily series and its latest quote from `data/market.db` for a 24h TTL
(`CACHE_TTL_MS`), refetching at most once a day.

The daily window follows from the provider quotas above rather than from how
often prices move. EODHD allows ~20 calls/day and FMP ~250/day, and the keyless
Yahoo fallback returns 429 from the datacenter prod IP. At ~1 fetch/day per symbol
the 24h window stays within quota; a 5-minute TTL (~288/day per symbol) would
exceed EODHD's and FMP's limits and fall back to the rate-limited Yahoo. So a
shorter quote TTL — and SWR `refreshInterval` polling on top of it — depends on a
higher-quota or unblocked provider, not on the TTL alone. (An earlier 5-minute
`QUOTE_TTL_MS` sat `void`-suppressed in the cache and read like dead code; it was
removed and its intent folded into the comment on `CACHE_TTL_MS`.)

A failed upstream is negatively cached for 3 min (`FAIL_BACKOFF_MS`) and the last
good value is served stale rather than blanked.

## Rate limiting

`/api/chat` is limited to **20 requests/minute** and `/api/import/image` to **10/minute**, per signed-in user (per address without one, as in the demo). A user can have **3** of those running at once, and 3 titles or memory extractions beside them ([lib/ai/in-flight.ts](../../lib/ai/in-flight.ts)): the daily caps are checked before a call and counted after it, so this bounds how far requests sent together can pass them. A reply is ended after **5 minutes** in all and a shorter call after **90 seconds**, so one that never answers gives its place back. Demo sessions add a **10-turn-per-session** cap on top. All are in-memory; replace with Upstash/Redis when you go multi-instance.

Limits by address count an IPv6 /64 as one visitor, and an IPv4 address written as IPv6 as that IPv4 address (`clientIp` in [lib/api/rate-limit.ts](../../lib/api/rate-limit.ts)).

`/mcp` is limited to **120 calls/minute per user** (not per IP). Auth POSTs are limited to 10/minute per IP, except the OAuth token and revocation endpoints, which get 20/minute per grant being redeemed, and 300/minute per IP for calls that present no grant this server issued. A real grant never waits behind those: hosted MCP clients refresh every user's tokens from one shared range of server addresses. The auth library's own per-IP limits on those two paths are switched off for the same reason. On `/mcp`, once an IP's presented credentials fail 30 times in a minute, further failing ones there get 429; a valid credential is always served. The in-memory limiter sweeps expired windows, so keys a caller chooses (a grant) can't grow it without bound.

Some ceilings are shared by everyone, and each caller has a smaller part of them, so one caller can't use a ceiling up for the rest. A request that is refused, or that can't succeed, draws on neither.

| Shared ceiling | One caller's part | Counts |
|---|---|---|
| 600 token calls a minute | 60 a minute per user | Only grants this server issued |
| 60 requests a minute naming an app nobody has approved yet (its metadata document is fetched) | 10 a minute per address, 20 per app host | Approved apps never count, so they keep working |
| 200 demo messages an hour | 40 an hour per address (four whole demos) | Only messages that can be answered |
| 500 price series an hour fetched from a provider for demos | 100 an hour per address (a signed-in user: 500 an hour of their own) | Only series nobody has fetched that day; past it, cached prices are served |
| 60 screenshot model calls a minute (`OCR_GLOBAL_LIMIT_PER_MIN`) | Twice that in ten minutes per user (60 screenshots by default) | Only readable images |

The demo-message and screenshot ones bound real spending. The OAuth ones are in [lib/mcp/oauth-limits.ts](../../lib/mcp/oauth-limits.ts), price fetches in [lib/market/lookup-limit.ts](../../lib/market/lookup-limit.ts), the others in [lib/api/rate-limit.ts](../../lib/api/rate-limit.ts).

### Fair turns

The app is one process, and SQLite reads and the math on them run to the end before anything else can. So each caller's database work goes one block at a time, with other people's requests let in between ([lib/api/work-turns.ts](../../lib/api/work-turns.ts)). After 2 seconds of work in a minute a caller's blocks are spaced out to leave others half the time; after **20 seconds** (demo sessions too, each on its own count), or with 100 requests already waiting, they get 429 `busy` with `Retry-After` until the minute is over. The app's screens wait that long, then load again by themselves. `withDb`, the broker import token and every MCP tool take turns, and code that goes on to heavy work after waiting for something calls `nextTurn()`. There is no limit on how many people are signed in or use the app at once.

Bodies over 2 MB (a sync, a chat with pictures) are held in memory while they arrive: **3** at once per caller, 20 in all, and none may take longer than 2 minutes (408 `too_slow`).

## Accounts and storage

New accounts, by passkey or Google, stop at `MAX_ACCOUNTS` in all and `MAX_SIGNUPS_PER_HOUR` across every address, and while the database is closed to new data. The check is where the user row is created, so no way to sign up skips it, and signing in never reaches it. An account holds at most 50 passkeys and 100 sessions; a new sign-in past that ends the oldest. Expired sessions and sign-in codes are deleted.

What each account stores is counted by triggers in app.db, so every write is covered whichever route, tool or job makes it, and requests sent together can't pass the limit. See [data-model.md § Storage limits](./data-model.md#storage-limits) for what counts, and [configuration.md](./configuration.md#environment-variables) for the settings.
## Where the data lives

| Item | Storage |
| --- | --- |
| Owner user/session/passkey | `data/app.db` (better-auth tables) |
| OAuth clients, grants, refresh tokens, signing keys; API key hashes | `data/app.db` (better-auth OAuth tables, `mcp_app_key`) |
| Owner portfolio/journal/etc | `data/app.db` (app tables) |
| Fund catalog/fees + NAV/quote cache | `data/market.db` (regenerable; not backed up) |
| Demo session data | In-memory app.db of at most 4 MB (a write past that gets 413 `demo_full`), keyed by demo cookie, swept after 1h idle; reads the shared real market.db |
| AI / provider keys | `.env.local` (never committed; gitignored) |

To wipe demo state across the whole server, restart the process. To wipe the owner DB, delete `data/app.db` (back it up first — there's a daily auto-backup at `data/backups/`).
