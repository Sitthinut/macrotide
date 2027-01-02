# Local development

A practical reference for the day-to-day dev loop. If you haven't run the app
yet, do the [Getting started tutorial](../tutorials/getting-started.md) first.

## Environment

```bash
cp .env.example .env.local
```

Minimum for a frictionless solo loop:

```sh
AUTH_DISABLED=1          # skip the passkey gate (trusted local dev only)
OPENROUTER_API_KEY=...   # optional — to import from a screenshot
```

The authoritative list of every variable the app reads — defaults, behavior,
and the code that reads each one — is the env-var table in
[configuration.md](../reference/configuration.md#environment-variables).
`.env.example` is a thin template; that table is the single source of truth.

## npm scripts

| Script | Does |
|---|---|
| `npm run dev` | Dev server with hot reload at `:3000` |
| `npm run build` | Production build (also typechecks everything) |
| `npm run start` | Serve a production build |
| `npm run lint` | Biome check |
| `npm run format` | Biome check `--write` (auto-fix) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest (run once) |
| `npm run test:watch` | Vitest in watch mode |
| `npm run db:seed` | Seed `data/app.db` with mock data |
| `npm run db:generate` | Generate a Drizzle migration from schema changes |
| `npm run db:drop:app` / `db:drop:market` | Drop a migration (dev: prefer drop + reseed over editing past migrations) |
| `npm run db:studio:app` / `db:studio:market` | Drizzle Studio — browse app.db or market.db |
| `npm run verify:data` / `verify:dev` / `verify:agent` | Made-up data with edge cases in `data/verify/`, the app running on it, and what a connected agent reads from it. See the [verify checklist](../../.claude/skills/verify/SKILL.md) |
| `npm run smoke:sec -- <FUND-CODE>` | Smoke-test the Thai SEC provider (needs `SEC_API_KEY`) |
| `npm run check:fund-fees` | Compare fund fees with the published factsheets (needs `pdftotext`; point `MARKET_DB_PATH` at a copy). See [market-data-pipeline.md](../explanation/market-data-pipeline.md#pipeline-1--the-fund-catalog-elt) |
| `npm run market:refresh` | POST the local admin market-refresh endpoint |

## Database

- SQLite via Drizzle ORM. The schema is [lib/db/schema/](../../lib/db/schema)
  (split into `app.ts` + `market.ts`); migrations run automatically on boot.
- App data lives in `data/app.db` (override with `DB_PATH`); regenerable market
  data lives in `data/market.db` (override with `MARKET_DB_PATH`). Both gitignored,
  along with the daily backups under `data/backups/`.
- To start clean: stop the server, delete `data/app.db`, restart, then
  `npm run db:seed`.
- Demo sessions use a separate per-session **in-memory** SQLite — never the file
  on disk. See [architecture](../explanation/architecture.md#owner-vs-demo-databases).

> Adding a table that holds user data? Give it a nullable `user_id`, as most app tables
> have, and scope its queries with `ownedBy`
> ([scope.ts](../../lib/db/queries/scope.ts)). Demo and built-in rows keep it `NULL`.

## Working in a git worktree

A worktree shares the repo but not its untracked files, so it starts without
`node_modules`, `.env.local` or `data/`.

- **Give it a real `node_modules`.** Next 16 runs Turbopack for both `next dev`
  and `next build`, and Turbopack rejects a symlinked `node_modules` ("Symlink
  [project]/node_modules is invalid, it points out of the filesystem root"). A
  symlink is enough for `tsc --noEmit` and Biome; to run dev or build, hard-link
  a copy from the main checkout instead (fast, and it shares disk):

  ```bash
  rm -f node_modules
  cp -al "$(git rev-parse --git-common-dir)/../node_modules" node_modules   # the main checkout's
  npm run dev   # picks the next free port if :3000 is taken
  ```

- **Sign in with a passkey.** With no `.env.local` there are no OAuth
  credentials, so the worktree is passkey-only; passkeys work on
  `http://localhost`. It also gets its own fresh `data/app.db`.
- **Never point unmerged code at a shared, real `market.db`.** A migration,
  crawl or backfill from an unmerged branch writes into the file every other
  checkout reads. Run such jobs against a copy (`MARKET_DB_PATH`), taken from a
  consistent snapshot rather than the live WAL-mode file.

## Tests

[Vitest](https://vitest.dev/). Tests live next to the code they cover
(`*.test.ts`) plus a few integration tests under `tests/`. Run `npm test` (or
`npm run test:watch` while iterating). CI runs typecheck, lint, tests and build on
pull requests and on pushes to `main`.

Unit tests can't reach the network: `tests/setup-network.ts` replaces `fetch` with
one that throws the URL, so a test that needs a response stubs `fetch` itself
(`vi.stubGlobal` / `vi.spyOn`).

**Never trust network-stubbed tests alone for an external source.** A bot-gated
endpoint can answer `200` with the expected `Content-Type` and an HTML challenge
page for a body, and synthetic fixtures hide that. Verify a new or changed
provider against the live endpoint (a smoke script or a one-off fetch) before
calling it done.

## Pre-commit hook

`simple-git-hooks` + `lint-staged` run Biome on staged files before each commit.
**Never** commit with `--no-verify` — if the hook fails, fix the issue. The
hook is installed by `npm install` (via the `prepare` script).

## Where things live

For the "where do I put X?" question, see the layer map in
[architecture](../explanation/architecture.md#where-it-lives). What a component may
import is in [AGENTS.md § Where things live](../../AGENTS.md#where-things-live).

## Before you change code

If you're an AI agent, read [AGENTS.md](../../AGENTS.md) in full — it covers the
non-obvious rules: the `withDb` requirement on every route that queries, the
context re-entry for work that finishes later, what a component may import, the
`quote_source` provider routing, and the product-copy vocabulary.
