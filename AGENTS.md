# AGENTS.md

Rules for AI agents working on this repo. Reference detail (env vars, architecture, the
data model, the API, feature deep dives) is in [docs/](./docs): start from
[llms.txt](./llms.txt) or [docs/README.md](./docs/README.md) and open only what you need.

## Sources of truth & what to update

Docs are part of the change: do a docs pass before committing, and give each fact one home.

| When you change… | Update… |
| --- | --- |
| Any behavior | the commit message and PR body, by capability. They are the change record: release notes come from merged PRs ([cut-a-release.md](./docs/how-to/cut-a-release.md)) |
| A notable user-facing capability | the [README.md](./README.md#features) Features list: shipped only, and a pitch rather than an inventory ([how to write a line](./docs/README.md#the-features-list)). Close its board issue |
| Env vars | the table in [configuration.md](./docs/reference/configuration.md#environment-variables), [.env.example](.env.example), and [auth-and-providers.md](./docs/reference/auth-and-providers.md) and [deploy.md](./docs/how-to/deploy.md) where they name it, all in one commit |
| Auth or security posture | [SECURITY.md](./SECURITY.md) and [auth-and-providers.md](./docs/reference/auth-and-providers.md) |
| An external data source | its feature doc, and [SECURITY.md](./SECURITY.md) if it touches auth |
| A settled technical decision | a one-line Picks row in [decisions/](./docs/explanation/decisions/README.md); a numbered ADR only for a contentious one |
| A doc added, moved or renamed | put it in the right [section](./docs/README.md#how-these-docs-are-organized), then update that folder's `README.md` index and its [llms.txt](./llms.txt) line |

- **Docs and code comments are timeless.** Describe behavior in the present tense, by
  capability: no issue or PR numbers, phase numbers or status tags (`[shipped]`, `[next]`).
  The one exception is an open issue, linked where a doc must mention behavior that isn't
  built yet. Issue numbers belong in commit subjects and PR bodies.
- **Never rewrite a numbered ADR** (`decisions/NNNN-*.md`) to match new behavior: it records
  a decision when it was made. Add a supersession note below the original text or write a
  new ADR, and put the current state in the Picks table.

### Project board conventions

Planned work is issues on the [board](https://github.com/users/Sitthinut/projects/2).

- **The board is public, so scope is code-level only:** app behavior, features, bugs,
  app-side security. **Never** server, host or deployment detail (prod paths, infra
  topology, deploy or secrets mechanics, host hardening). A host-only finding gets no issue,
  and an existing one that turns out host-only is removed, not described.
- **Every new issue** gets a Priority (**P0** urgent or blocking, **P1** next iteration,
  **P2** active backlog, **P3** deferred), Status **Backlog**, one `area:*` label and one
  type (`bug` / `enhancement` / `documentation`).
- **Move the Status as you go:** In Progress on start; Done when merged to `origin/main`,
  then close the issue.
- **One branch per testable flow.** Don't split one flow into many issues or branches. An
  unrelated bug found on the way gets its own issue.
- **Before proposing or adding a feature,** check
  [Deciding what to build](./docs/explanation/product-direction.md#deciding-what-to-build).

## Personal data — never commit

This is a personal investing app. Do **not** put any of the following in
committed code, fixtures, tests, or docs:

- Real Thai fund codes the owner actually holds (use generic placeholders like
  `EXAMPLE-FUND-A`).
- Broker / fund-house brand names beyond what's already in editorial content.
- Email addresses, account names, real portfolio sizes, real cost basis.
- Any third-party private-company product names where embedding their identity
  could imply endorsement or violate TOS (e.g., commercial fund supermarkets).
  Reference only public, official data sources (Thai SEC, Yahoo Finance,
  exchange-published indices).
- Real ledger rows, balances, holdings, account numbers or key suffixes — and
  not in issues, PR bodies, commit messages or comments either (production
  holds real users' data; code and tests use demo data only).
- Names of private tooling or infrastructure: the deployment's hosts, paths,
  hooks or private repos. Public text describes the app, written generically
  ("deployments should keep the origin unreachable").

Tests use synthetic data only. If you need a real fund code to test against,
ask the user — never invent one and commit it as if it were real.

## DB routing — read before touching a route handler

Two SQLite files split by lifecycle: **app.db** (precious: accounts, the `transactions`
ledger and its derived `holdings`, plans, journal; `getAppDb()`/`getDb()`) and **market.db**
(regenerable: catalog, fees, NAV/quote cache; `getMarketDb()`). No FK or join crosses the
boundary: read each handle and join app-side. Full model:
[architecture.md § Two databases](./docs/explanation/architecture.md#two-databases-split-by-lifecycle).

- **Every route handler that queries MUST run inside `withDb`**
  ([lib/api/with-db.ts](./lib/api/with-db.ts)). It reads the `macrotide_demo` cookie and
  picks the right app.db; skip it and demo writes leak into the owner DB.
- **Bearer-authenticated routes are the one exception** (the broker import token's
  `withImportToken`, `/mcp` in [lib/mcp/handler.ts](./lib/mcp/handler.ts)): they carry no
  cookie, so they resolve the user from the credential and enter that user's owner context
  with `runWithDbContext`. The user id must never be null there (null reads the shared rows).
- **Work that finishes after `withDb` returns** has lost its scope: capture the context and
  re-enter with `runWithDbContext(ctx, …)`, or demo writes land in the owner DB.
- **"Owner" doesn't mean sole user.** The persistent `app.db` holds every user's rows, and
  `OWNER_EMAIL` names the admin account. **Request** queries scope per user
  (`ownedBy`/`ownedBucketIds`). A **batch job** (nightly prewarm, reconcile) has no request
  and reads all users on purpose: don't make one single-user.
- **Never write a position to `holdings`.** It is a projection of the ledger: write a ledger
  event, and the position follows. Units and average cost are folded on read, so don't
  re-add those columns.
- **Save only facts in the ledger.** A row stores what the user gave: units, a Balance's ฿
  `value` or a trade's ฿ `amount`. NEVER write a figure derived from market data into
  `transactions` (units as value ÷ NAV, an amount as units × NAV, or an average cost from
  derived units). The missing side is worked out at the fold
  ([resolve-derived-units.ts](./lib/db/queries/resolve-derived-units.ts)), so it corrects
  itself when a NAV lands or changes. Why, with examples:
  [balances-and-history.md](./docs/explanation/balances-and-history.md#the-rules-that-hold-everywhere).

## Demo mode

"Try the demo" gives each visitor a private in-memory app.db over the shared real market.db
([architecture.md § Owner vs demo databases](./docs/explanation/architecture.md#owner-vs-demo-databases)).

- The demo never calls a model, so it can't spend the OpenRouter budget: keep screenshot
  import out of it.
- **Test the demo path whenever you touch `/api/plan` or any route that writes.**

## Where things live

Concept-to-code index: [architecture.md § Where it lives](./docs/explanation/architecture.md#where-it-lives).

- **Components MUST NOT import from `@/lib/mock/*`**, which is for `db:seed` and the demo
  only, or call `lib/db/queries/` (importing a type is fine): they reach data through a
  fetcher in [lib/fetchers/](./lib/fetchers).

## Provider routing via holdings.quote_source

A holding's `quote_source` decides where its price comes from. The providers, their order and
quotas: [auth-and-providers.md § Market data providers](./docs/reference/auth-and-providers.md#market-data-providers-indices--fx--stocks).
Adding one: [architecture.md § Market data](./docs/explanation/architecture.md#market-data).

- **The value names the asset class, never the provider** (`"thai_mutual_fund"`, `"market"`;
  a new one would be `"crypto"` or `"bond"`), so swapping a provider changes only the registry.
- **Tickers stay bare** (`K-FIXED-A`), with no routing in them. The one exception is a stock
  listed in Thailand, stored as `PTT.BK`: any path that takes a new ticker must settle a plain
  code through `resolveListings` (`lib/db/queries/listed-codes.ts`), since hundreds of SET
  codes are also US tickers or Thai funds.

## Cost and security invariants

- Every paid model call (today only reading an imported screenshot) needs a signed-in user,
  and passes the daily token cap, the optional `DAILY_CENTS_BUDGET_*` cost cap
  ([lib/ai/meter.ts](./lib/ai/meter.ts)) and the running-at-once limit
  ([lib/ai/in-flight.ts](./lib/ai/in-flight.ts)) before the first call.
- `AUTH_DISABLED=1` is for trusted local dev only. It opens the **persistent** owner `app.db`,
  not a throwaway one, so what you save there stays.
- Changing `PUBLIC_APP_URL` in production breaks existing passkeys.

## Build, lint, test

Scripts, worktree setup and tests: [local-development.md](./docs/how-to/local-development.md).

- After changing anything a user or their agent sees, follow the
  [verify checklist](./.claude/skills/verify/SKILL.md) before calling it done.
- **Never** commit with `--no-verify`: if the pre-commit hook fails, fix the issue.

## Migrations (Drizzle)

- Put a new table in the schema file matching its lifecycle: precious in `app.ts`,
  regenerable in `market.ts` ([lib/db/schema/](./lib/db/schema)).
- Generate with `npm run db:generate`; migrations run on boot for both files. They are
  **forward-only**: in dev, prefer `db:drop:app`/`db:drop:market` and a reseed over
  hand-editing one.

## UI components

Build new UI from the existing design system: `.holding` rows, `.stats-strip`, `.hero-block`,
`.section-header`, the `.ledger-edit` editor, `components/ui/`, and the rest of
[design-system.md](./docs/reference/design-system.md). Propose a new pattern only when nothing
fits, and say so.

## Product copy & vocabulary

For every word a user or their agent sees: UI strings, toasts, titles, MCP tool descriptions.

- **Voice:** formal and friendly, plain English over jargon, no emojis unless the user asks.
- **Write "Macrotide"** in prose; `macrotide` only in identifiers (repo, paths, hostnames, code).
- **Agents are the user's own.** The app has no AI persona, chat or memory. An AI that connects
  over MCP is an **"agent"** ("your agents", "the agents you connect"); name one (Claude,
  Claude Code, Codex) only where the docs say it can connect. In **Account → Connected apps**
  the connection itself is an "app". "Advisor" stays only in code (`lib/advisor/`,
  `source = 'advisor_tool'` on old rows).
- **Copy never says Macrotide advises, recommends or decides:** it keeps the record and
  calculates, and agents act for the user.
- **Dates and times:** store UTC, show device-local, never print the timezone, and pin
  date-only values to UTC. Read
  [design-system.md § Dates and times](./docs/reference/design-system.md#dates-and-times)
  before writing date code.
