# Configuration

How Macrotide reads configuration, and the canonical list of every variable.

## How it works

All runtime configuration comes from **environment variables**, read from
`.env.local` in development (gitignored) and from the process environment in
production (e.g. a systemd `EnvironmentFile`; see [deploy.md](../how-to/deploy.md)).

- `.env.example` is a **thin template** — copy it to `.env.local` and fill in.
- The app is **secure by default**: a fresh checkout with no vars set refuses to
  render the dashboard (auth required) and can't read screenshots (no key). You
  opt *in* to riskier or richer behavior. See
  [design principles](../explanation/design-principles.md).

## Environment variables

The canonical reference for every `process.env.*` the app reads — default, the
code that reads it, and its behavior. This table is the single source of truth;
keep it in sync with [.env.example](../../.env.example) when adding/renaming vars
(see [When you change a variable](#when-you-change-a-variable)).

### AI / model selection

The app calls a model for one thing: reading a screenshot someone imports. Why these
models: [inference-strategy.md](../explanation/inference-strategy.md).

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `OPENROUTER_API_KEY` | — (required to read screenshots) | [lib/portfolio/ocr.ts](../../lib/portfolio/ocr.ts), [app/api/import/image/route.ts](../../app/api/import/image/route.ts), [scripts/check-openrouter-budget.ts](../../scripts/check-openrouter-budget.ts) | Importing from a screenshot returns 503 without it; the rest of the app works. |
| `OCR_MODELS` | `google/gemini-2.5-flash-lite,google/gemini-3.1-flash-lite` | [lib/portfolio/ocr.ts](../../lib/portfolio/ocr.ts) | Add-holdings image extraction (vision), as a comma-separated `primary,fallback` chain. NOT tier-gated — same model for all users (bounded, rate-limited one-shot). Each must be vision-capable. Auto-retries on the primary's provider error / rate-limit against the chain's second model; a single-model value pins one model with no fallback. |
| `OCR_GLOBAL_LIMIT_PER_MIN` | `60` | [lib/api/rate-limit.ts](../../lib/api/rate-limit.ts) (`OCR_GLOBAL_RATE_LIMIT`) | Process-wide ceiling on total vision/OCR **model calls** per minute across ALL callers — a circuit breaker on top of the per-user limit, bounding owner-key spend even if the per-user limit is spread across accounts. Charged per model call: a detect-then-route image import counts as two (classify + extract). One user may use twice this number in ten minutes. |

`tier` (`public` or `trusted`, in `account_tier`) sets only how large a user's daily
allowance is; every tier uses the same model. The owner changes it in **Admin**.

### Auth (better-auth)

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `AUTH_SECRET` | dev fallback (`macrotide-dev-secret-change-me`) | [lib/auth/index.ts](../../lib/auth/index.ts) | REQUIRED in production (boot throws if `NODE_ENV=production` and unset). |
| `AUTH_DISABLED` | unset | [app/page.tsx](../../app/page.tsx), [lib/auth/session.ts](../../lib/auth/session.ts), [lib/api/with-db.ts](../../lib/api/with-db.ts) | Set to `1` to skip the login gate on trusted local dev only. A production server refuses to start with it unless `PUBLIC_APP_URL` is on this machine or a private network (loopback, a private address, or a name such as `home-server.local`), over HTTP and HTTPS alike; the dev server doesn't check ([lib/auth/open-access.ts](../../lib/auth/open-access.ts)). |
| `AUTH_RP_NAME` | `Macrotide` | [lib/auth/index.ts](../../lib/auth/index.ts) | Passkey relying-party display name. |
| `AUTH_RP_ID` | inferred from `PUBLIC_APP_URL` | [lib/auth/index.ts](../../lib/auth/index.ts) | Override only if you understand WebAuthn `rpID` rules. |
| `PUBLIC_APP_URL` | `http://localhost:3000` (implicit) | [lib/auth/index.ts](../../lib/auth/index.ts), [lib/auth/base-url.ts](../../lib/auth/base-url.ts), [lib/portfolio/ocr.ts](../../lib/portfolio/ocr.ts) | Canonical URL. Used for OpenRouter `HTTP-Referer`, WebAuthn origin, and the connector address `<PUBLIC_APP_URL>/mcp`. Changing this in prod breaks existing passkeys and connected apps. Connected apps (MCP) need HTTPS: on plain HTTP other than localhost they're turned off (a startup warning, `/mcp` answers 404, Account hides them) and the rest of the app runs normally. |
| `OWNER_EMAIL` | unset (no owner) | [scripts/backfill-owner.ts](../../scripts/backfill-owner.ts), [lib/auth/owner.ts](../../lib/auth/owner.ts) | Names the owner account. The backfill attaches `NULL`-owned rows to it + grants `trusted`; at runtime it identifies the owner for the admin UI (gate is **fail-closed** — unset → nobody is owner). **Must be in the running app's env, not just for the one-off script.** Run `npx tsx --env-file=.env.local scripts/backfill-owner.ts` once after migrating. Idempotent. |

### Auth — OAuth + signup gate

All optional and **env-gated**: with none set, the app runs passkey-only and the
`/login` page hides the OAuth buttons / Turnstile widget. A provider counts as
"enabled" only when BOTH its id and secret are present.

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `GOOGLE_CLIENT_ID` | unset | [lib/auth/providers.ts](../../lib/auth/providers.ts) | Enables "Continue with Google" (needs `GOOGLE_CLIENT_SECRET` too). |
| `GOOGLE_CLIENT_SECRET` | unset | [lib/auth/providers.ts](../../lib/auth/providers.ts) | Server-only. |
| `TURNSTILE_SITE_KEY` | unset | [lib/auth/turnstile.ts](../../lib/auth/turnstile.ts), [/api/auth-config](../../app/api/auth-config/route.ts) | **PUBLIC** — shipped to the browser to render the widget. |
| `TURNSTILE_SECRET_KEY` | unset | [lib/auth/turnstile.ts](../../lib/auth/turnstile.ts) | Server verifies the email-signup token here (OAuth sign-in is not gated — the provider authenticates the user). **When unset, verification is BYPASSED (dev pass).** The Google OAuth callback URI must point at `<PUBLIC_APP_URL>/api/auth/callback/google`. |

Rate limiting: `/api/auth/*` POSTs are IP-limited via `AUTH_RATE_LIMIT`
(10/min/IP — [lib/api/rate-limit.ts](../../lib/api/rate-limit.ts)), wired in
[app/api/auth/[...all]/route.ts](../../app/api/auth/[...all]/route.ts).

### Legal pages

All optional and operator-configurable so the repo ships nothing
operator-specific; `/legal/terms` + `/legal/privacy` read them at render.

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `OPERATOR_NAME` | unset → "a single individual" / "the operator" | [lib/legal/config.ts](../../lib/legal/config.ts) | Who runs this instance, shown on both legal pages. |
| `CONTACT_EMAIL` | unset → no email, just "contact the operator" | [lib/legal/config.ts](../../lib/legal/config.ts) | Contact shown (as a `mailto`) on both pages. **No fallback to `OWNER_EMAIL`** — set this only to publish a real address. |
| `LEGAL_JURISDICTION` | unset → governing-law clause omitted | [lib/legal/config.ts](../../lib/legal/config.ts) | Governing-law jurisdiction (e.g. `Thailand`). |

The "Last updated" date is the `LEGAL_LAST_UPDATED` constant in
[lib/legal/config.ts](../../lib/legal/config.ts) (bump it when editing the copy, not
an env var). Sign-up consent is an inline notice under the create-account button
("By continuing, you agree to the Terms and Privacy Policy"), not a checkbox.

### Database

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `DB_PATH` | `data/app.db` | [lib/db/client.ts](../../lib/db/client.ts), [lib/mock/seed.ts](../../lib/mock/seed.ts) | app.db (system of record) path. Relative paths resolved from CWD; parent dir auto-created. |
| `MARKET_DB_PATH` | `data/market.db` | [lib/db/client.ts](../../lib/db/client.ts) | market.db (regenerable market data) path. Same `data/` volume as app.db; not backed up. |

### Quotas + tier gating

Per-user metering only applies to **authenticated** requests. Single-owner /
`AUTH_DISABLED` mode (`getUserId()` === null) is never metered, and demo
sessions can't read screenshots at all.

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `DAILY_TOKEN_BUDGET_PUBLIC` | `20000` | [lib/db/queries/usage.ts](../../lib/db/queries/usage.ts) | Daily input+output token cap per `tier='public'` user. Checked before a screenshot is sent to OpenRouter; resets at UTC midnight. Malformed/≤0 → default. Always on (the floor). |
| `DAILY_TOKEN_BUDGET_TRUSTED` | `200000` | [lib/db/queries/usage.ts](../../lib/db/queries/usage.ts) | Same, for `tier='trusted'` users. |
| `DAILY_CENTS_BUDGET_PUBLIC` | unset → **cost cap OFF** | [lib/db/queries/usage.ts](../../lib/db/queries/usage.ts) | Optional daily **cost** ceiling in US cents per `tier='public'` user. Checked alongside the token cap (either tripping refuses the import). Unset or malformed/≤0 → disabled (no invented money cap; the token cap still applies). |
| `DAILY_CENTS_BUDGET_TRUSTED` | unset → **cost cap OFF** | [lib/db/queries/usage.ts](../../lib/db/queries/usage.ts) | Same, for `tier='trusted'` users. |
| `USER_STORAGE_LIMIT_MB` | `50` | [lib/db/storage-limit.ts](../../lib/db/storage-limit.ts) | What one account may store in app.db, in MB: ledger, journal, plan, portfolios, targets, broker links, API keys, the change log, and any chats and memories saved by earlier versions. At the limit new data is refused (413 `storage_full`); reading, exporting, archiving and deleting always work, and nothing stored is removed. `0` = no limit. Read at startup; blank or malformed → the default, as for the four below. |
| `DATABASE_LIMIT_MB` | `2048` | [lib/db/storage-limit.ts](../../lib/db/storage-limit.ts) | Size of app.db at which everyone's new data is refused (503 `database_full`) until it is raised or room is made. Checked every few seconds. `0` = no limit. |
| `MIN_FREE_DISK_MB` | `1024` | [lib/db/storage-limit.ts](../../lib/db/storage-limit.ts) | Free disk space to keep. Below it new data is refused the same way, and the daily backup is skipped when the copy would go below it. `0` = off. |
| `MAX_ACCOUNTS` | `10000` | [lib/auth/sign-up-limits.ts](../../lib/auth/sign-up-limits.ts) | Accounts there may be in all. Past it nobody new can sign up, by passkey or Google; signing in is never affected. An account never finished (no passkey or Google link, and no live session) doesn't count. `0` = no ceiling. |
| `MAX_SIGNUPS_PER_HOUR` | `60` | [lib/auth/sign-up-limits.ts](../../lib/auth/sign-up-limits.ts) | New accounts an hour from every address together; one address may make a sixth of them. `0` = no brake. |
| `MODEL_PRICES` | built-in table | [lib/db/queries/usage.ts](../../lib/db/queries/usage.ts) | JSON map `{"<model-id>":{"in":<USD/Mtok>,"out":<USD/Mtok>}}` keyed by the model id OpenRouter reports back, merged OVER the built-in prices. Drives the cost estimate that feeds `DAILY_CENTS_BUDGET_*`. Set it when `OCR_MODELS` names a model the built-in table doesn't price. Unpriced (zero-cost) models contribute 0 cost. Malformed JSON → built-ins. |

The cost cap is **off by default** — until you both set a `DAILY_CENTS_BUDGET_*`
and run a priced model, only the token cap bites. Cost is an *estimate*
(`served tokens × MODEL_PRICES`), not a provider-reported charge.

#### Account-level spend probe

A separate guard from the per-user caps above: a server-run probe
([scripts/check-openrouter-budget.ts](../../scripts/check-openrouter-budget.ts))
that watches the **whole account's** OpenRouter spend against the key's monthly
limit — read live from `GET /api/v1/key`, so the cap lives only in the OpenRouter
dashboard and can't drift into the repo — and signals when spend nears it, before
the 403 that would stop every screenshot import.

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `OPENROUTER_BUDGET_HEARTBEAT_URL` | unset → no ping | [scripts/check-openrouter-budget.ts](../../scripts/check-openrouter-budget.ts) | Optional heartbeat URL the probe uses two ways. On a **warn or critical** reading it **POSTs a one-line spend summary to the URL's `/fail` sub-path** (the standard dead-man convention) to raise a threshold alert. And on **healthy/warn** it **GETs the base URL** as a dead-man liveness ping. It deliberately **withholds the ping on critical and indeterminate** — so a critical `/fail` stays a sustained incident, and a *persistently* unreadable API (the `/key` read is retried on a transient hiccup first) stops the heartbeat and surfaces via the dead-man. Size the monitor's grace to **≥ ~1.5× the run cadence** so a single non-pinging run is tolerated but two-plus in a row fire. Spend thresholds are CLI flags on the job unit (`--warn-pct` / `--crit-pct`, default 80 / 95), not env — the dollar cap itself is read from OpenRouter, never declared here. The systemd unit + monitor wiring are server-side ops. |

### External data sources

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `SEC_API_KEY` | — (Thai funds render as "—" without it) | [lib/market/providers/sec-thailand.ts](../../lib/market/providers/sec-thailand.ts) | Thai SEC Open API subscription key (Primary or Secondary — both valid). Header: `Ocp-Apim-Subscription-Key`. Covers all 6 product groups under one subscription. |
| `SEC_INGEST_DIVIDENDS` | off | [lib/jobs/refresh-fund-catalog.ts](../../lib/jobs/refresh-fund-catalog.ts) | `1` adds the full dividend-payment-history bulk sweep to the catalog crawl (the endpoint has no date filter, so each pass re-reads all payments — small in practice, ~40 pages). Lands in `fund_dividend_history`. |
| `FMP_API_KEY` | — (chain falls through to EODHD → ETF proxy → Yahoo) | [lib/market/providers/fmp.ts](../../lib/market/providers/fmp.ts) | Financial Modeling Prep. REAL US index levels for `^GSPC`/`^NDX`/`^DJI` via `/api/v3/historical-price-full`. Free tier ≈ 250 req/day — first in the `market` chain for the US indices it covers. Matches only those symbols + only when set. |
| `EODHD_API_KEY` | — (chain falls through to ETF proxy → Yahoo) | [lib/market/providers/eodhd.ts](../../lib/market/providers/eodhd.ts) | EOD Historical Data. REAL global index levels via `{CODE}.INDX` (e.g. `GSPC.INDX`, `NDX.INDX`, `N225.INDX`, **`SET.INDX`** for Thailand). Free tier ≈ 20 req/day — second in the chain; covers Nikkei + SET that FMP's free tier lacks. Matches only mapped index symbols + only when set. |
| `TWELVE_DATA_API_KEY` | — (falls back to keyless Yahoo, which 429s from datacenter IPs) | [lib/market/providers/twelvedata.ts](../../lib/market/providers/twelvedata.ts) | ETF-proxy layer for `market`-sourced series (indices, FX, stocks). When set, used after FMP/EODHD; maps index symbols to tracking ETFs (SPY/QQQ/DIA/THD/…) since raw index symbols aren't on the free plan, and serves arbitrary US stocks/ETFs (AAPL, VOO). Free tier ≈ 800 req/day, 8 req/min. ACWI stays an ETF; Gold stays XAU/USD. |
| `ALPACA_API_KEY_ID` + `ALPACA_API_SECRET_KEY` | — (chain falls through to keyless Yahoo) | [lib/market/providers/alpaca.ts](../../lib/market/providers/alpaca.ts) | Alpaca daily bars (IEX feed). Keyed fallback for arbitrary US stocks & ETFs, used after Twelve Data and — unlike Yahoo — answers from datacenter IPs. Free tier ≈ 200 req/min, 7+ yr history, no card/KYC (a paper account suffices), and **no "personal use only" clause** (cleanest free terms for a multi-user server). Both vars required; matches only equity-shaped `market` tickers (skips caret indices + FX pairs). Credentials ride the `APCA-API-KEY-ID` / `APCA-API-SECRET-KEY` headers. Note: the free IEX close is exchange-sourced, not the official consolidated print — fine for a rarely-hit fallback on liquid names. Also powers the **most-actives screener** ([lib/market/screener.ts](../../lib/market/screener.ts)) that seeds the US popular-prewarm warm set. |
| `OPENFIGI_API_KEY` | — (anonymous tier: 25 req/min, 10/batch) | [lib/market/figi.ts](../../lib/market/figi.ts) | OpenFIGI key (free, no card — [openfigi.com](https://www.openfigi.com)). Maps a US ticker → its composite **FIGI**, the rename-persistent, MIT-licensed anchor stored on a US holding (`holdings.catalog_figi`) so a renamed ticker (FB→META) still resolves to its current symbol + NAV. Optional: a key lifts the limit to 25 req/6s + 100 symbols/batch, speeding the nightly `us_securities.figi` backfill. Unset ⇒ enrichment still runs (slower); a US holding then anchors on its bare ticker until enriched. Header `X-OPENFIGI-APIKEY`; never logged. |

### One-click broker import

Points the "Connect your broker" feature at a broker. The broker's identity and
API shape live in a **connector manifest** (DATA only — the collector/parser code
stays broker-agnostic in `@macrotide/connector-sdk`), supplied one of three ways below
(checked in order). All unset → the feature hides itself (paste / screenshot
import still work). Authoring guide: [add-a-broker-connector.md](../how-to/add-a-broker-connector.md).

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `BROKER_CONNECTOR_PATH` | unset | [lib/portfolio/connector.ts](../../lib/portfolio/connector.ts) | Path to a local manifest JSON (recommended for self-host), or a **comma-separated list** to run several brokers side by side. Real manifests live gitignored under `.connectors/`; see [.connectors/example.json](../../.connectors/example.json) for the full shape. |
| `BROKER_CONNECTOR_URL` | unset (used only if `…PATH` unset) | [lib/portfolio/connector.ts](../../lib/portfolio/connector.ts) | URL the app fetches the manifest from (shared / published connectors), or a comma-separated list. Cached ~5 min in-memory; data-only, so low-risk. |
| `BROKER_IMPORT_*` | unset (used only if neither above set) | [lib/portfolio/connector.ts](../../lib/portfolio/connector.ts) | Legacy individual vars (`_HOST`, `_PLAN_PATH`, `_HISTORY_PATH`, `_PENDING_PATH`, `_SOURCE_TAG`, `_DISPLAY_NAME`, `_OPEN_URL`, `_LOGIN_URL`) — back-compat for the manifest's endpoint fields; superseded by `BROKER_CONNECTOR_PATH`/`URL`. No `shape` support (defaults only). |

The per-user import token the userscript carries is a stored secret (months of
broker read access), not an env var — it lives in `settings` and rotates on
Disconnect ([lib/db/queries/broker-token.ts](../../lib/db/queries/broker-token.ts)).

### Dev-only

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `DEV_ALLOWED_ORIGIN` | unset (localhost only) | [next.config.ts](../../next.config.ts) | One extra origin added to Next's `allowedDevOrigins` so the dev server trusts a non-localhost host (reverse proxy, Codespaces, LAN IP, tunnel). Hostname only, no scheme; a leading wildcard (`*.example.ts.net`) covers several hosts. Without it, a non-localhost dev host has its HMR/RSC requests blocked as cross-origin and React never hydrates (buttons dead, plain links still work; the dev log says "Blocked cross-origin request to Next.js dev resource"). No effect on prod builds. |

### Framework

| Var | Default | Read by | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` (set by Next.js / build tooling) | [lib/auth/index.ts](../../lib/auth/index.ts) | Gates the `AUTH_SECRET` requirement and cookie `secure` flag. |

## When you change a variable

Update these together, in the same commit — never one without the others:

1. The table above.
2. [.env.example](../../.env.example) (the template).
3. [auth-and-providers.md](./auth-and-providers.md) and/or [deploy.md](../how-to/deploy.md) where they
   reference the specific variable.

This rule is also recorded in the [AGENTS.md doc-stewardship table](../../AGENTS.md#sources-of-truth--what-to-update).
