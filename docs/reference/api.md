# API routes

Catalog of the Next.js App Router route handlers under
[`app/api/`](../../app/api). This is a hand-maintained map; the route files
themselves are the source of truth for exact request/response shapes. A test
(`tests/api-doc-catalog.test.ts`) gates it against drift — it fails CI if a route
is undocumented, a documented route no longer exists, or an exported HTTP method
is missing from the Methods column. Keep this table in step when you add, remove,
or rename a route.

> **Convention.** Every handler that reads or writes the database runs inside
> `withDb`, which routes the query to the owner DB or the per-session demo DB
> based on the `macrotide_demo` cookie. See
> [architecture § owner vs demo databases](../explanation/architecture.md#owner-vs-demo-databases)
> and [AGENTS.md § DB routing](../../AGENTS.md#db-routing--read-before-touching-a-route-handler).
> Bearer-authenticated routes (the broker import token, `/mcp`) are the
> exception: they resolve the user from the credential and enter that user's
> owner context directly.

Any route can also answer:

| Status | `error` | When |
|---|---|---|
| 413 | `storage_full` | A write that would take the account past its storage limit. `message` says what to do |
| 503 | `database_full` | A write while the server has no room for new data |
| 429 | `busy` | The caller has used their share of working time for now; retry after `Retry-After` |
| 408 | `too_slow` | A large body that didn't arrive in time |

## Portfolio data

| Route | Methods | Purpose |
|---|---|---|
| `/api/buckets` | GET, POST | List / create investment buckets (portfolio slices); POST accepts only the editable fields (name up to 200 characters, plus type label, icon, color, brokerage, notes, goal, target model and allocation, and `noTarget`), the server assigns the id and owner, and anything else returns 400 `validation_failed` |
| `/api/buckets/[id]` | GET, PATCH, DELETE | Read / update / delete a bucket; PATCH takes the same editable fields and limits as create. On both, a target model id the caller can't see (another user's template, or none) returns 400 `validation_failed` |
| `/api/holdings` | GET, POST | List positions / add one. POST writes an `opening` anchor to the ledger; the holding is its projection ([ADR 0004](../explanation/decisions/0004-unified-ledger-positions-derived.md)); adding a ticker a broker connection already syncs into that portfolio is refused (`409 synced_duplicate`) to prevent a silent double-count. Each listed position carries `fundClosure` (`{ secStatus, closedOn }`) when the fund it is bound to has closed, else null |
| `/api/holdings/[id]` | GET, PATCH, DELETE | Read / edit / delete. PATCH edits the single backing event in place (or appends a `snapshot` for multi-event positions); metadata updates the row; DELETE removes the ticker's ledger events. On a broker-synced holding, changing its `source` or `ticker` is refused (`409 managed_source`) since the connection owns its identity and the edit would desync on the next sync; other metadata stays editable. `noTarget` marks the holding "No target"; on a cash account it is refused (`400 cash_uses_reserved`) |
| `/api/holdings/series` | GET | Value-over-time for one holding — `units × NAV × fx` per date plus its cost-basis line (`?ticker=`, `range`). The per-position slice of the portfolio replay ([ADR 0005](../explanation/decisions/0005-value-over-time-ledger-replay.md)), folded across every bucket the instrument appears in; powers the Position page chart |
| `/api/transactions` | GET, POST | List / batch-add ledger transactions (bucket-scoped). POST accepts trade deltas **and** position anchors (`opening`/`snapshot`, both shown as a "Balance"); an anchor or a split may carry `amount` 0. An optional per-row `marketPrice` records the asset's current price (custom-asset pricing). When a row gives a ฿ figure but no `units`, the server derives them from the price on the row's own date — `units = total ÷ (row price ?? NAV(tradeDate))`, never average cost. A Balance states a ฿ `value`; a buy/sell/reinvest uses its `amount`. A value-only **Balance** it can't price returns **422** `{ error: "needs_units", tickers }`; an un-priceable amount-only **trade** is best-effort (saved with units left empty for the lot engine to flag). Repeat anchors for a fund auto-promote (the first is `opening`, later ones become `snapshot`) so a later balance re-bases units without double-counting. Sign derived from `kind`; every write rebuilds the affected buckets' derived holdings. An optional per-row `fundProjId` picks the fund for a code more than one fund has used (400 `fund_choice` with a plain `message` when it can't be recorded, writing nothing); the response's `linkedTo` names the fund each such code is linked to and why |
| `/api/transactions/[id]` | PATCH, DELETE | Edit / delete a single ledger event (the inline-edit path); rebuilds the bucket's holdings. PATCH also accepts `marketPrice` (a Balance's current price). Amount sign is re-derived server-side from `kind` |
| `/api/transactions/analytics` | GET | Realized gains, money-weighted return (XIRR), cost-basis timeline. Scoped to the caller's buckets; `?bucket=<id>` narrows to one portfolio (404 if not the caller's) and `?ticker=<sym>` to one instrument for a Position page. `?cash=funds` sets the return basis to **Funds only** — excludes uninvested investable cash from the money-weighted return (the default includes it); `role=reserved` cash is excluded either way (its accounts, by portfolio and name, are read from the earmarks store and carved out symmetrically). `estimatedPrices` lists held positions valued at a stand-in price (last recorded price or average cost) because their own NAV isn't cached yet |
| `/api/earmarks` | GET, POST, DELETE | List / set / remove cash earmarks — designate part (`amount`) or all (`null`) of a cash account as reserved for a purpose. Keyed on `(bucketId, ticker)`; POST upserts, DELETE removes. Owner-scoped; the reserved-vs-investable split is computed read-time (`resolveEarmarks`) |
| `/api/plan` | GET, PUT | Read / replace the investment plan (markdown) |
| `/api/plan/edit` | POST | Apply an Advisor-proposed plan edit (`applyPlanEdit` + upsert) |
| `/api/journal` | GET, POST | List / create journal entries |
| `/api/journal/[id]` | GET, PATCH, DELETE | Read / update / delete a journal entry |
| `/api/models` | GET, POST | List / create model portfolios; POST accepts only the editable fields, type-checked (name and an allocation totalling 100%, ±0.1, required; each slice's color and asset class optional), the server assigns the id and owner and never creates a built-in; malformed JSON returns 400 `bad_request`, an invalid field 400 `validation_failed`. A user's own template carries expected return, volatility and fee estimated from its mix on every read ([`computeModelFigures`](../../lib/portfolio/model-figures.ts)), plus `estimate` (fee coverage, unclassified share); built-ins keep their written figures |
| `/api/models/[id]` | GET, PATCH, DELETE | Read / update / delete a model portfolio; PATCH takes any subset of the same editable fields as create (name, tagline, blurb, allocation slices, horizon, risk, pros and cons), with the same errors; figures are never written, only estimated. A built-in can't be changed or deleted (404) |
| `/api/models/estimate` | POST | Estimated return, volatility and fee for `{ allocation }`, which needn't total 100% yet; the template editor's live figures |
| `/api/targets/apply` | POST | Accept side of the Advisor's template proposal (`propose_target_model`): creates or updates the caller's own template and, if asked, sets it as the plan's or one portfolio's target, in one transaction. A template or portfolio that isn't the caller's returns 409 `refused` |
| `/api/analysis` | GET | Portfolio health / composite score |
| `/api/analysis/look-through` | GET | Underlying-exposure look-through for the caller's holdings — aggregated across all buckets or scoped to one (`?bucket=<id>`); needs market.db (per-fund underlying data), so it is computed server-side and injected into the Portfolio health check for accurate diversification scoring |
| `/api/portfolio/fee-creep` | GET | Identifies held share classes that have a cheaper active peer with the same asset-class and region exposure in the same tax wrapper (another class of the same fund counts, marked `sameFund`); each finding includes the held class's own TER, up to three cheaper alternatives sorted cheapest-first, and a deterministic suppression key; returns an empty array when no savings opportunities exist; archived/rejected findings are hidden via the resurface ratchet |
| `/api/portfolio/action-items` | GET, POST, DELETE | Persist user actions on generated portfolio advice items (Archive / "Not for me"); GET returns the caller's current hidden set; POST records an action by deterministic `itemKey` with an optional reason chip or free text (a "Not for me" also writes a Journal feedback entry in the same transaction so the rejection is reviewable by Advisor); DELETE restores a hidden item |
| `/api/portfolios/series` | GET | Portfolio value time series (for charts), plus `fxRates`: today's rate into baht for each held foreign currency, which the holdings snapshot values foreign holdings with |
| `/api/portfolios/reorder` | PATCH | Persist a manual display ordering for the caller's portfolios — accepts `{ orderedIds: string[] }` and writes a `position` index for each; ids the caller does not own are silently skipped |
| `/api/holdings/propose` | POST | Accept side of the Advisor holding-proposal flow — commits a `propose_holding` tool-call result to the ledger once the user clicks Accept in the chat card; the proposal can only attach a holding to a bucket the caller owns; a ticker a broker connection already syncs into that bucket is refused (`409 synced_duplicate`) to prevent a double-count; an optional `fundProjId` picks the fund for a code more than one fund has used (400 `fund_choice` when it can't be recorded), and the created holding carries `linkedTo`; rejecting a proposal is client-only and never reaches this route |
| `/api/holdings/source` | GET, POST | GET lists the caller's distinct source labels with holding counts and a `managed` flag (label belongs to a live broker connection). POST renames a label across all of the caller's holdings — `{ from, to }` body; empty `to` clears the label; scoped to the user's own buckets so it cannot touch another user's rows; a managed label is refused (`409 managed_source`) since renaming it would desync the connection, and renaming a manual label *into* a managed one is refused (`409 managed_target`) since it would trap the holdings under a read-only managed source |

## Market data

| Route | Methods | Purpose |
|---|---|---|
| `/api/quotes` | GET | Cached NAV / price quotes for the `source:ticker` pairs in `refs`, or without it for the caller's own holdings; `refresh=1` re-fetches the caller's own holdings through the provider chain (refs derived server-side) |
| `/api/fx` | GET | Trade-date FX rate for a currency into THB (`?from=USD&on=YYYY-MM-DD`) — "1 `from` unit, in baht" on that date, via the keyless Frankfurter cross-rate cache. Powers the Add/Record currency picker's auto-filled rate for a non-THB cost basis; `rate` is null on a cold cache so the client falls back to a manual figure |
| `/api/market/indices` | GET | SET + global index levels and deltas |
| `/api/market/news` | GET | Market news (RSS) |
| `/api/market/benchmark` | GET | Total-return index series for a named benchmark (`?key=`, `?range=`); used by the Portfolio "VS" overlay to draw the benchmark line; returns an empty series when the market cache is cold (client treats that as unavailable, never as zero) |
| `/api/market/indicators` | GET, PUT | GET returns the caller's selected market-indicator symbols plus the full addable catalog (label / group / tier metadata); PUT `{ symbols: string[] }` replaces the selection (order preserved; unknown symbols dropped; empty list resets to defaults) |
| `/api/admin/refresh-market` | GET, POST | Trigger a market data refresh (admin) |
| `/api/admin/status` | GET | Returns `{ isOwner: boolean }` for the current session; used by the UI to decide whether to show the Admin entry point — not a security boundary (each admin action enforces authorization independently); always 200 |
| `/api/admin/users` | GET | Owner-only — lists every user with id, email, name, tier, and today's token usage; returns 403 for non-owners |
| `/api/admin/users/[id]/tier` | POST | Owner-only — sets a user's account tier (`{ tier: "public" \| "trusted" }`); returns 403 for non-owners; the owner cannot demote their own account to `public` (409 lockout guard) |

## Funds & screener

| Route | Methods | Purpose |
|---|---|---|
| `/api/funds` | GET | Parent fund catalog, filtered + cheapest-TER first (one row per fund, with the fund-level fee) |
| `/api/fund-classes` | GET | Priceable **share classes** for the Explore screener (per-class fee / tax / NAV / 1Y return / fund size; `trackingIndex` filters to index-style funds tracking a normalized index family, e.g. `S&P 500`). **Browse** is a buy list filtered to one audience — default retail; `access` (the "Access" facet: `accredited` \| `ultra` \| `both`) instead shows **only** that restricted tier. **Search** (`query`) finds any *active* fund, including ones an individual can't subscribe to (accredited/ultra/provident/institutional/fixed-term), but deprioritizes them — they surface only on a strong/exact match and rank below buyable hits |
| `/api/fund-classes/resolve` | GET | Validate a ticker — is it a priceable class, or a parent with multiple classes |
| `/api/fund-classes/under-code` | GET | `?tickers=A,B&bucket=<id>`: for each code more than one fund has used (a closed fund's code taken by a live one), its funds (name, status, close date, the days each can have been held, whether it can be held under the code or only under its class codes), the fund an entry goes to when its dates don't settle it, and the fund the portfolio already holds the code as. Codes one fund has used are left out; 404 for a portfolio that isn't the caller's |
| `/api/funds/index-families` | GET | The live "Tracks" facet menu — every index family with at least one active index-style tracker, most-tracked first, with tracker counts |
| `/api/quote-source` | GET | Resolve each `tickers=A,B,C` symbol's price source against the real catalog — the single authority: in the catalog → `thai_mutual_fund`, otherwise → `manual` (custom). No shape guessing. Powers the importer's on-the-fly source badge |
| `/api/funds/[projId]` | GET | Fund detail + enrichment + share classes (accepts a proj_id, parent abbr, or class ticker) |
| `/api/funds/[projId]/series` | GET | Daily NAV + AUM history for one share class (`range` param) |
| `/api/us-securities` | GET | US-listed **stock & ETF** catalog for the Explore US segment + Add-holding autofill: search by `query` (symbol prefix / name), filter `type` (`stock` \| `etf`), `sort` (`symbol` \| `name`), paged via `limit`/`offset` |
| `/api/us-securities/[symbol]` | GET | One US security's catalog row (symbol, name, type, exchange) |
| `/api/us-securities/[symbol]/series` | GET | Daily price history (USD) for one US stock / ETF (`range` param), through the shared market cache; empty for a symbol that isn't in the catalog |
| `/api/us-securities/[symbol]/view` | POST | Fire-and-forget demand signal on a real detail open (bumps `view_count`) — kept off the series GET so the chart's cache key stays prefetch-warmable |
| `/api/search` | GET | Unified Explore **"All"** search across both catalogs (Thai funds + US stocks & ETFs): `query` (free text → flat relevance), `type` (`all` \| `thai` \| `us` \| `us_stock` \| `us_etf`), paged via `limit`/`offset`. Idle (no `query`) ranks by popularity (US) / AUM (Thai) |
| `/api/explore/shelves` | GET | Explore "All" **idle browse** — curated cross-asset shelves (low-cost Thai index funds, low-cost index ETFs, popular US stocks), each ranked by its own signal. Searching uses `/api/search` instead |

## Chat & Advisor

| Route | Methods | Purpose |
|---|---|---|
| `/api/chat` | POST | Streaming chat; injects memory, runs Advisor tool-calls. Takes `user` and `assistant` messages holding text and image attachments as data URLs; anything else in a message is left out |
| `/api/chat/capabilities` | GET | Reports which optional chat features are available for this session (e.g. `imageUpload`); computed server-side because the relevant config and the demo cookie are not visible to the client; purely informational — the chat route enforces the actual capability gates |
| `/api/chat/threads` | GET, POST | List / create chat threads |
| `/api/chat/threads/[id]` | GET, PATCH, DELETE | Read / rename / soft-delete a thread |
| `/api/chat/threads/[id]/title` | POST | Auto-title a thread after its first exchange |
| `/api/chat/threads/[id]/close` | POST | Close a session → extract memory + mark idle |
| `/api/chat/threads/[id]/latest-reply` | DELETE | Remove the latest assistant reply (Retry re-asks the prior user turn) |
| `/api/chat/search` | GET | Full-text search across the user's chats. Like every search here, it uses the first 200 characters of the query (`MAX_QUERY_CHARS`) |
| `/api/import/image` | POST | OCR an import screenshot. Auto-classifies holdings-snapshot vs transaction-history, then runs the matching extractor; returns `{ docType, confidence, holdings? \| transactions? }` so the client can confirm a low-confidence guess. An optional `as=holdings\|transactions` form field skips detection (used when the user picks). Needs `OPENROUTER_API_KEY` (503 without), counts against the user's daily AI limit (429 `daily_limit` at it, 429 `ai_busy` while three of the user's AI requests are running), and isn't part of the demo (403) |
| `/api/import/broker/connectors` | GET | Lists every configured broker connector (display name, host, login / open links) for the Connect-a-broker picker; never the install URL, which holds the import token; 404 in a demo session |
| `/api/import/broker/token` | GET, POST | GET mints (or returns the existing) per-user broker import token together with the connector's display name, install URL, and broker-history URL; POST rotates the token, invalidating any installed userscript; both need a sign-in from the last 24 hours, and an older one gets 403 with code `SESSION_NOT_FRESH` (an installed userscript is unaffected: its routes check the token itself); disconnecting the last broker also replaces the token, on any sign-in and without returning it; 404 when no broker is configured or in a demo session |
| `/api/import/broker/userscript/[token]/[name]` | GET | Serves the install-ready userscript for the configured brokers — the full loader for a `.user.js` `[name]`, or the metadata-only block for a `.meta.js` (the manager's `@updateURL` version check). Authenticated by the import `[token]` in the path, NOT a session cookie, so the manager's cookie-less install/update fetch succeeds (CORS-opened for the same reason); the served script carries `@downloadURL`/`@updateURL` for manager auto-update whenever `@version` (`1.<protocol>.<revision>`) moves — a breaking protocol bump or a silent script-revision bump. Broker endpoints stay server-side (env only); 404 when no broker is configured; 401 for an unknown/rotated token |
| `/api/import/broker/runtime` | GET | Returns the runtime connector config for the installed userscript (`?c=` or `?host=` selects a connector); authenticated by the import token (no cookies); drives the gather so broker endpoints can change without a reinstall; `installUrl` is the app's own address, never the install link, since the loader keeps this config in the broker site's storage; the response's `collectorVersion` (the protocol axis only) tells an old loader when a breaking change means it must reinstall |
| `/api/import/broker/ingest` | POST | Commit-and-deduplicate a broker export into the ledger; accepts the raw broker export JSON (authenticated, before the body is read, by either a session cookie or the `x-import-token` header); routes each broker account's orders to its own portfolio (created on first import, then follows the user's mapping in Settings → Connections); skips orders already in the ledger by `external_id` so re-syncs are idempotent; an export whose `source` matches no configured connector returns 400 `unknown_source` and writes nothing; size limits (constants in `lib/portfolio/broker-sync-limits.ts`) are checked before any write and the writes run in one transaction, so a refused or failed sync saves nothing: 413 `payload_too_large` (body over 25 MB), 400 `too_many_accounts` (over 50 accounts in one export), `account_limit` (would link more than 100 broker accounts per user; accounts already linked keep syncing), `too_many_rows` (over 20,000 orders), `label_too_long` (login label over 254 characters), or `field_too_long` (an account code, account name, fund code or order reference over its limit). Each account's result carries `linkedTo` for new orders under a code more than one fund has used |
| `/api/import/broker/connections` | GET, PATCH, DELETE | Manage broker-import connections (Settings → Connections): GET lists each known account with its mapped portfolio and last-sync status; PATCH remaps or merges an account to a portfolio (existing or newly-named); DELETE unlinks an account or an entire broker connector, with an optional `mode=purge` to also remove that account's imported transaction history; an account is identified by its broker and account code together, so two brokers sharing a code stay separate, and a PATCH for an account that isn't linked returns 404 `connection_not_found` without creating anything |

## Memory

| Route | Methods | Purpose |
|---|---|---|
| `/api/memory/preferences` | GET | List active stored preferences |
| `/api/memory/preferences/[id]` | POST, DELETE | Restore / delete a preference (30-day trash) |

See the [memory feature guide](../explanation/memory.md) for the model behind these.

## Auth, account & demo

| Route | Methods | Purpose |
|---|---|---|
| `/api/auth/[...all]` | (better-auth) | All better-auth endpoints (sign-in, sign-up, passkey, OAuth callbacks) plus the OAuth authorization server for MCP clients (`/oauth2/authorize`, `/oauth2/token`, `/oauth2/consent`, `/oauth2/revoke`, `/jwks`); POSTs are IP-rate-limited via `AUTH_RATE_LIMIT`, except `/oauth2/token` and `/oauth2/revoke`, which get their own limits ([lib/mcp/oauth-limits.ts](../../lib/mcp/oauth-limits.ts)) per IP, per grant being redeemed and per user, since hosted clients call from shared server addresses; the OAuth plugin's own per-IP limits on those two paths are off. The JWT plugin's session-to-token `/token` route is disabled |
| `/api/auth-config` | GET | Which auth methods are enabled (drives the `/login` UI; exposes the public Turnstile site key) |
| `/api/account/usage` | GET | Per-user token usage against the daily budget, and `storage: { usedBytes, limitBytes }` (null without an account) |
| `/api/demo` | POST, DELETE | Start / end a demo session (sets / clears the `macrotide_demo` cookie) |

## Connected apps (MCP)

The MCP endpoint and the Account → Connected apps screen. How a client connects, what the tools return and the security model: [mcp.md](./mcp.md).

| Route | Methods | Purpose |
|---|---|---|
| `/mcp` | POST | MCP endpoint for the user's own agents (Streamable HTTP, stateless, JSON responses; serves the 2026-07-28 protocol and 2025-era clients). Authenticated only by `Authorization: Bearer` — an OAuth access token from macrotide's authorization server (audience-bound to this URL, 15-minute lifetime, and refused unless the user's consent for that client is still live) or an API key (`mtk_…`); never by the session cookie. No credential → 401 with an RFC 9728 `WWW-Authenticate` pointer to the resource metadata; a token without `macrotide:read` → 403 `insufficient_scope`; revoked, expired or unknown → 401 `invalid_token`. Rate-limited to 120 calls a minute per user (`MCP_RATE_LIMIT`), and after 30 failed credentials in a minute from one IP, further failing ones get 429 while valid ones are still served (`MCP_AUTH_FAILURE_LIMIT`); 404 when `AUTH_DISABLED=1`. GET and DELETE answer 405 |
| `/api/connected-apps` | GET, DELETE | GET lists the caller's connected apps (OAuth grants: client id, self-declared name, identity host, scopes, connected date), live API keys (name, first characters, scopes, created / last used / expiry dates; never the key) and the latest three changes apps made (app name, summary, time, undone time, and `detail`, as in the changes list). DELETE `{ clientId }` disconnects an app: deletes its consent and every token it holds, so its next MCP call fails (404 `not_found` when it isn't connected). 403 `account_required` in a demo session or under `AUTH_DISABLED` |
| `/api/connected-apps/keys` | POST | Create an API key: `{ name, expiresInDays?, access? }` (name up to 60 characters; expiry 1–3650 days or none; `access` `"read"` (default), `"add"` (adds `macrotide:write`) or `"edit"` (adds `macrotide:write` and `macrotide:edit`); `"write"` is accepted as the older name of `"add"`). Returns 201 with the plaintext key, shown only in this response (only its SHA-256 is stored); 409 `too_many_keys` past 20 live keys; 400 `validation_failed`; 403 `account_required` as above |
| `/api/connected-apps/changes` | GET | Changes connected apps made (kept 180 days), newest first, 50 per page: `?before=<nextBefore>` for the next page (`nextBefore` is null on the last), `?client=<clientId>` for one app; the first page also returns `clients` (the apps that made changes) for the filter. Each change carries `detail`: `{ action: "add" | "edit" | "delete", items }`, one item per row, plan line or entry (`label`; `change: "added" | "removed"` for plan lines; `fields` with `name`, `before`, `after` for an edit, or what a deleted row held), or null for a change it can't describe. 403 `account_required` in a demo session or under `AUTH_DISABLED` |
| `/api/connected-apps/changes/[id]/undo` | POST | Undo one change a connected app made, only if what it left is still exactly as it left it: deletes what an add wrote (a journal entry, the transaction batch), writes edited rows back column for column, re-inserts deleted rows (transactions, journal entries) under their original ids with any holding details they took with them, or restores the plan's previous text. 409 `changed_since` with a reason, changing nothing, when something changed since, when it would break a fund's balance rows (a later balance left without its starting balance, two starting balances, a start dated after a later balance), or when it would put back a manual row for a ticker a broker connection now syncs into that portfolio; 409 `already_undone`; 404 when the change isn't the caller's |
| `/api/connected-apps/keys/[id]` | DELETE | Revoke one of the caller's API keys (effective on its next request); 404 when the caller has no live key with that id |

The OAuth discovery documents live outside `/api`: `/.well-known/oauth-protected-resource` (and the path-inserted `/.well-known/oauth-protected-resource/mcp`) and `/.well-known/oauth-authorization-server` (and `/.well-known/oauth-authorization-server/api/auth`). The consent screen is the page `/oauth/consent`.
