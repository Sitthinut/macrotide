# Macrotide

![Macrotide — the investing backend for agents. A phone showing a written investing plan and a laptop showing the portfolio.](./app/opengraph-image.png)

[![CI](https://github.com/Sitthinut/macrotide/actions/workflows/ci.yml/badge.svg)](https://github.com/Sitthinut/macrotide/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Sitthinut/macrotide/actions/workflows/github-code-scanning/codeql/badge.svg)](https://github.com/Sitthinut/macrotide/security/code-scanning)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

_The investing backend for agents._

Give every agent you use a single source of truth for your portfolio, plan and
market data. Macrotide keeps the record and does the calculations; your own AI
agents, connected over [MCP](./docs/how-to/connect-an-app.md), do the reasoning. It's
built for investors in Thailand, with Thai funds, stocks and cash in one record.
Why: [product direction](./docs/explanation/product-direction.md).

> ⚠️ **Experimental** — a personal-use project, not investment advice.

## Features

Agents record, check, compare and plan; the app is for looking, in **three main
tabs** — Portfolio, Explore, and Journal — on phone, tablet and desktop, with
light/dark/system themes.

**Agents**

- **Connect your own agents** — let Claude, Claude Code, Codex or any MCP app read your portfolio, performance, plan and journal, and compare Thai funds on all-in cost, hedging, returns and risk, and spot dividends you haven't recorded, with your own sign-in; allow it to add or also edit if you choose, with every change logged and undoable

**Portfolio, ledger & analytics**

- **Unified ledger** — your holdings are an event-sourced projection of one buy / sell / balance ledger, so every figure self-corrects on the latest NAV; full-screen History and per-fund Position pages with in-place edits, custom self-priced assets, tracked cash you can reserve for a purpose so an emergency fund doesn't drag your return, and graceful handling of unknown cost basis
- **Performance** — headline total return on contributed capital, with a full breakdown: realized and unrealized gains, time-weighted period returns, money-weighted return (XIRR) per-fund and whole-portfolio, cost-basis timeline, contributions and income
- **Wealth-over-time chart** — value, return, or funds-vs-cash composition over time, replayed from your ledger so it shows what you actually held (exited funds included)
- **Plain-language health checks** — allocation drift, blended fees, cash drag, and look-through diversification (underlying single-name concentration, feeder-aware); fee-creep alerts you can dismiss or snooze
- **Flexible import** — paste, a screenshot, CSV, or typed rows, all reviewed in one editable list before saving; symbol autocomplete; enter by units or value, in baht or a foreign currency
- **Broker auto-sync** — connect a broker once and it imports your full order history and keeps it in sync, each account as its own portfolio
- **Account checks** — compare any account with what your broker or bank shows, see what is missing before anything changes, and know when each one last matched
- **Plan & journal** — a written investment plan your agents can read and add to, plus notes, decisions, questions, and saved articles

**Funds & market data**

- **Fund & stock finder** — fuzzy, feeder-aware search across priceable Thai **share classes** and the full US **stock & ETF** universe; screen by tracked index (S&P 500, SET50…) for the cheapest trackers, ranked by fee, with ticker-aware autofill when you add a holding
- **Fund & stock detail** — price and fund-size (AUM) history, holdings, and feeder look-through; US names add a daily chart and honest ETF holdings (a leveraged fund shown by its underlying, not its swap counterparty), and link to the cheapest funds with the same exposure — all derived from real holdings, so it stays comprehensive and self-updating
- **Market data** — Thai fund NAVs and history (Thai SEC), US prices, benchmark indices and FX, over a resilient stale-on-error cache
- **Benchmarks & models** — match-or-beat the market on a total-return basis (global, US, regional, and Thai indices); browse, fork, and edit model portfolios with estimated return, risk, and fees, and set one as the target that drives drift and health checks, or write the target as shares and limits any fitting fund can meet, for the whole plan or each portfolio, leaving out money you keep outside any target

**Platform**

- **Sign-in** — passkeys and Google, with an isolated, ephemeral per-session demo on its own in-memory SQLite
- **Multi-user** — per-user data isolation, tiers and quotas, owner admin
- **Storage** — a two-database SQLite split (precious `app.db` + regenerable `market.db`) on Drizzle, with daily backups
- **Scheduled jobs** — NAV/AUM history pre-warm and a nightly SEC fund-data ELT pipeline run on systemd timers, so your view stays current

For what's next see the **[project board](https://github.com/users/Sitthinut/projects/2)**;
for shipped detail see the [merged pull requests](https://github.com/Sitthinut/macrotide/pulls?q=is%3Apr+is%3Amerged), [releases](https://github.com/Sitthinut/macrotide/releases) and the **[docs/](./docs)**
user + developer guide.

## Tech stack

- [Next.js 16](https://nextjs.org/) (App Router) + React 19 + TypeScript
- Hand-rolled CSS — design tokens, light/dark/system themes (no Tailwind)
- Hand-rolled SVG sparklines + recharts interactive charts
- [Biome](https://biomejs.dev/) for lint and format; [simple-git-hooks](https://github.com/toplenboren/simple-git-hooks)
  with [lint-staged](https://github.com/lint-staged/lint-staged) for pre-commit
- SQLite + [Drizzle ORM](https://orm.drizzle.team/) for persistence; per-session
  in-memory SQLite for the demo mode
- [Model Context Protocol](https://modelcontextprotocol.io/) server for agents, and the
  [Vercel AI SDK](https://sdk.vercel.ai/) via [OpenRouter](https://openrouter.ai/) to read
  screenshots
- [better-auth](https://www.better-auth.com/) + passkeys for sign-in — see
  [auth-and-providers.md](./docs/reference/auth-and-providers.md), [SECURITY.md](./SECURITY.md), [deploy.md](./docs/how-to/deploy.md), [AGENTS.md](./AGENTS.md)

## Quick start

```bash
git clone <repo-url> macrotide
cd macrotide
npm install
npm run dev
```

Open <http://localhost:3000>. A fresh boot lands on `/login`; click
**Try the demo** to spin up an isolated in-memory SQLite seeded with mock
data. For solo localhost dev, copy `.env.example`
to `.env.local` and set `AUTH_DISABLED=1` to skip the login screen — see
[auth-and-providers.md](./docs/reference/auth-and-providers.md). Importing from a screenshot needs
`OPENROUTER_API_KEY`; everything else works without it.

Scripts:

```bash
npm run dev        # dev server (hot reload)
npm run build      # production build
npm run start      # serve production build
npm run lint       # Biome check
npm run format     # Biome check --write
npm run typecheck  # tsc --noEmit
```

## Project layout

```text
macrotide/
├── app/
│   ├── (auth)/login/        Passkey sign-in screen
│   ├── api/                 Route handlers: buckets, holdings, journal, plan,
│   │                        models, quotes, funds, market, connected apps,
│   │                        demo, auth/[...all], admin
│   ├── layout.tsx, page.tsx, error.tsx, globals.css
├── components/
│   ├── screens/             Portfolio, Journal, Models, Account, Connect,
│   │                        Connected apps, Settings (Explore lives in FundSelect.tsx)
│   ├── App.tsx, ClientApp.tsx, AppPanels.tsx, charts.tsx, *Sheet.tsx, …
├── lib/
│   ├── advisor/             Read tools the MCP server gives agents
│   ├── ai/                  Limits on calls to the screenshot model
│   ├── api/                 Rate-limit + with-db helpers for route handlers
│   ├── auth/                better-auth singleton + session helpers
│   ├── db/                  Drizzle client, schema, migrations, queries,
│   │                        per-session demo SQLite, daily backup
│   ├── fetchers/            SWR fetchers (client-side data layer)
│   ├── market/              Provider registry + cache + indices
│   ├── mcp/                 MCP server: sign-in, tools, limits, change log
│   ├── mock/                Seed data + demo seed (used by db:seed)
│   ├── portfolio/           Allocation/concentration analytics, plan parser,
│   │                        plan-edit helper
│   ├── static/              Shared types, tax-wrapper notes
│   │                        and placeholder analytics
│   ├── format.ts, useViewport.ts, useScrollHide.ts
├── packages/
│   └── connector-sdk/       @macrotide/connector-sdk — broker-agnostic
│                            connector contract + parser/collector builder
├── data/                    SQLite + daily backups (gitignored)
├── tests/                   Vitest
├── docs/                    User + developer guide (Diátaxis)
│   ├── tutorials/           Learning by doing (getting-started)
│   ├── how-to/              Tasks (local-development, import, deploy)
│   ├── reference/           Lookup (configuration, auth-and-providers, api, data-model, design-system)
│   └── explanation/         Why (architecture, design-principles, decisions/ + research/)
├── llms.txt                 Machine-readable docs map for AI agents
├── README.md, AGENTS.md, SECURITY.md, LICENSE
```

Only convention-mandated files stay at the repo root (README, AGENTS, SECURITY,
LICENSE); everything else navigable lives under `docs/`.

## Documentation

Full docs live in **[docs/](./docs)**, organized with the
[Diátaxis](https://diataxis.fr/) framework:

- **New here?** [docs/tutorials/getting-started.md](./docs/tutorials/getting-started.md)
- **Building on it?** [docs/how-to/local-development.md](./docs/how-to/local-development.md)
  and [docs/explanation/architecture.md](./docs/explanation/architecture.md)
- **Looking something up?** [docs/reference/](./docs/reference) (config, API, data model)
- **An AI agent?** Read [AGENTS.md](./AGENTS.md), then [llms.txt](./llms.txt) →
  [docs/README.md](./docs/README.md).

## Contributing

This is an experimental personal project. PRs and issues are welcome but
expect slow / opinionated responses. If you're picking up something from the
[project board](https://github.com/users/Sitthinut/projects/2), comment on the
issue first so we don't duplicate work.

## License

[MIT](./LICENSE)
