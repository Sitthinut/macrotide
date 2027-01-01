# Data model

Macrotide stores data in **two** SQLite databases via Drizzle ORM, split along a
lifecycle boundary. The schema is defined in `lib/db/schema/` (split into
[app.ts](../../lib/db/schema/app.ts) + [market.ts](../../lib/db/schema/market.ts),
re-exported from `index.ts`) — **those files are the source of truth**; this page
is an orientation map. Migrations live in `lib/db/migrations/` and run
automatically on boot.

## The two databases

- **app.db** (`DB_PATH`, default `data/app.db`) — the **system of record**:
  accounts/auth, buckets, holdings, plans, journal, models, settings and
  usage/tier, plus tables kept from earlier versions. Precious; backed up
  nightly. Reached via `getAppDb()` (alias `getDb()`).
- **market.db** (`MARKET_DB_PATH`, default `data/market.db`) — **regenerable**
  market data: the fund catalog/fees/performance/portfolio, feeder look-through,
  and the NAV/quote cache (`fund_quotes`/`nav_history`). Rebuilt from upstream;
  **not** backed up. Reached via `getMarketDb()`.

No FK or SQL join crosses the boundary. `holdings` links to market data only via
the soft `quote_source` + `ticker` cache key, resolved in app code (never a
join); a query module touching both reads each handle and joins app-side. Both
files sit under the same `data/` volume. Demo sessions get an isolated in-memory
app.db but share the real market.db read-write (same warm cache as real users).

## Tables at a glance

### Application data (app.db)

| Table | Holds | Key columns / notes |
|---|---|---|
| `buckets` | Portfolio slices (Core, SSF, experiment, …) | `target_allocation` (JSON), `target_model_id`, `no_target` ("No target": left out of drift, its own target kept but ignored), `position` (sidebar order), `user_id` |
| `transactions` | The canonical event ledger — the single source of truth for positions ([ADR 0004](../explanation/decisions/0004-unified-ledger-positions-derived.md)). DELTAS (`buy`/`sell`/`dividend`/`fee`/`split`/`reinvest`) move a position; ANCHORS (`opening`/`snapshot`) assert an absolute position at a date. | `bucket_id` (FK, cascade), `kind` (TEXT, Zod-validated), `trade_date` (economic event date), `units`, `price_per_unit` (avg cost on anchors), signed THB `amount` (the return primitive; 0 for a snapshot, −cost for a costed opening), `fee`, `quote_source`, `fx_to_thb`, `import_batch_id`; `fund_proj_id` + `fund_class_name`, the share class someone **stated** for the row (an operator or agent pick under a code more than one fund has used), never filled in by the app ([ADR 0007](../explanation/decisions/0007-fund-identity-on-the-ledger.md)). **No `user_id`** — scoped through its bucket. |
| `holdings` | A DERIVED projection of the ledger (one row per held position: per fund, so two funds under one code are two rows, keyed by `position_key`), reconciled after every ledger write — not typed directly. Stores no position columns: `units`/`avg_cost` are folded from the ledger on READ (`listHoldings`/`getHolding` overlay the live position — ADR 0004), so they always reflect the latest NAV and can't go stale; `avg_cost` is `null` when cost is unknown. The row also stores portfolio/source/color and custom-asset metadata. The `ticker` is stored in its official **catalog case** (custom/cash keep the typed case) and matched case-insensitively (`tickerKey`). For catalog-backed funds, fund facts (`thai_name`, `english_name`, `category`, `asset_class`, `region`, `ter`) **and the current symbol** are read from `market.db` at read time and stale `app.db` values are ignored — resolved through a **layered, most-stable-first** catalog anchor — `catalog_isin` → `(catalog_proj_id, catalog_class_name)` — so even a multi-class rebrand (which changes the ticker *and* the class_name) stays linked where an ISIN is published. A US (`market`) holding anchors instead on `catalog_figi` (its composite FIGI — the rename-persistent US security id), so a US ticker rename (FB→META) resolves the same way. | `bucket_id` (FK, cascade), `quote_source` (routing key), `catalog_isin` + `catalog_proj_id` + `catalog_class_name` (the layered Thai share-class anchor) + `catalog_figi` (the US anchor); all `null` for custom/cash; `no_target` ("No target" for one holding, never for cash; kept across rebuilds, gone once the position is fully sold). (The SEC `unique_id` is an AMC/company code, not a security id, so it is NOT used as an anchor.) Read overlay + projection: `lib/db/queries/holdings.ts`, `lib/db/queries/holding-enrichment.ts`, `lib/db/queries/project-holdings.ts`. |
| `account_checks` | What each saved [account check](../explanation/account-checks.md) found, one row per holding or cash account compared. Rows are only added, or removed by an undo | `user_id`, `bucket_id` (FK, cascade), `check_id` (groups one check), `kind` (`position` \| `cash`), `ticker` + `position_key`, `outcome` (`matched` \| `differs`), `record_units` and `shown_units`, `together` (JSON, accounts checked as one), `as_of` (the day of the figures), `figures_from` (`sync` \| `screenshot` \| `typed`), `complete`, `checked_at`; `fingerprint` hashes the ledger rows behind it, so whether a match still holds is decided on read and never stored |
| `plans` | The investment plan | Single-row in v1; `markdown`, `selected_model_id`, `user_id` |
| `journal_entries` | Notes, decisions, questions and reading (`kind` is one of `note`, `decision`, `question`, `reading`) | `kind`, `tags` (JSON), `pinned`, `archived_at`, `user_id` |
| `model_portfolios` | Built-in + custom model allocations | `built_in`, `allocation` (JSON slices: label, pct, optional ticker, color and `assetClass`) or `rules` (versioned JSON: overall mix, parts with groups, limits, cash reserve; `allocation` is then `[]` and the figures null, see [`lib/portfolio/target-rules.ts`](../../lib/portfolio/target-rules.ts)), risk/return metadata, `user_id`. A custom template's return, volatility and fee are estimated from its mix on read ([`lib/portfolio/model-figures.ts`](../../lib/portfolio/model-figures.ts)); built-ins keep their written figures and are never edited in place. A plan's target is `plans.selected_model_id`; a portfolio's own is `buckets.target_model_id` |
| `action_item_states` | Archive / "Not for me" suppression for generated Portfolio action items (fee-creep flags today) | one row per (`user_id`, `item_key`); `state` ∈ archived / not_for_me, optional `reason` (chip key or free text), `snapshot_savings_pp` (magnitude baseline for the resurface check), `item_type`. Keyed by a deterministic `item_key` (`lib/portfolio/action-item-key.ts`) since the items carry no row of their own. (`snooze_until` is a dormant legacy column — Snooze is dropped.) |
| `settings` | Key-value store with no `user_id` column. Per-user values live under keys that carry the user id (`<name>:<userId>[:<sub>]`, `owner` when signed out; see `userSettingKey`), such as each user's broker import token and broker sync details. No API route lists it. | `key` → `value` (JSON) |

### Market data (market.db — written by the market layer + the SEC crawl)

The SEC crawl is **ELT**: it lands verbatim payloads in `sec_raw`, then a separate
API-free transform ([lib/jobs/transform-fund-catalog.ts](../../lib/jobs/transform-fund-catalog.ts))
derives the `fund_catalog` + `fund_fees` columns from them. Re-deriving a field is
a seconds-long transform re-run (`npm run jobs:transform-catalog`), not an ~80-min
re-crawl — and nothing fetched is discarded, so a later transform can read fields
the current mappers ignore.

| Table | Holds | Key columns / notes |
|---|---|---|
| `sec_raw` | Verbatim SEC Open API payloads — the **raw landing** (EXTRACT/LOAD) the crawl writes before any transform | PK (`endpoint`, `proj_id`, `row_key`); `payload` is the JSON-stringified SEC item; `fetched_at` stamps the land. One table per *every* endpoint (`general-info/profiles`, `factsheet/fees`, `factsheet/risk-spectrum`, the `daily-info/aum` snapshot, …) — adding one (any of the ~20 the API exposes) is a new `endpoint` value + a transform step, never a schema change. `row_key` discriminates rows within one (endpoint, proj_id): share class for profiles, fee identity for fees, `""` for a per-fund singleton |
| `fund_quotes` | Latest NAV + performance per ticker | `ticker` PK, `nav`, `d1_pct`, `ytd_pct`, `y1_pct`, `deepest_range` (widest series range fetched — lets a wider request deepen a fresh-but-shallow cache) |
| `nav_history` | Daily NAV (+ fund AUM) history — **append/update only, never time-pruned** | Composite PK (`ticker`, `date`); `nav`, `net_asset` (fund total net assets / AUM, when the source reports it) |
| `fund_catalog` | SEC-sourced fund universe (parent-level: one row per `proj_id`) — **derived by the transform from `sec_raw`**, not hand-edited | keyed by `proj_id`; `current_ter` is a **derived cache** of the latest TER (maintained by `upsertFundFees`; source of truth stays `fund_fees`) — picked from the **representative retail class**, not a fee-waived sibling, so the parent fee reflects what a retail buyer pays; a `0` rate means the SEC has no charged figure yet (a new fund, or the `main` placeholder) and resolves to NULL "no published fee", never a free fund and never the prospectus maximum; `invest_region` is what the mandate allows, from the SEC's `invest_country_flag` — `foreign` (code 1), `domestic` (3, no foreign investment), `mixed` (2 or 4, may invest in both, though many hold mostly Thai assets today); `fx_hedging_policy` is the hedging rule the fund states to the SEC (NULL = not stated), set per fund, with `per-class` where its classes differ; `proj_retail_type` is the SEC's audience code; `retailTier()` (lib/market/retail-tier.ts) maps it to an eligibility tier — `retail` (R/G/null), `accredited` (A/B/H = AI/HNW), `ultra` (X = UI), `provident` (V), `institutional` (N/F) — driving the screener's buy-list gate (browse filters to one audience via the "Access" facet — default retail, or exclusively accredited/ultra/both) and the search demotion of non-buyable funds; `asset_class` is derived **risk-spectrum-first**: the SEC factsheet risk code (RS1/RS2 → `cash`, RS3/RS4 → `bond`, RS6/RS7 → `equity`, RS8 → `alternative`) is the primary signal, falling back to the `policy_desc` label + money-market name match for funds without a code or with an ambiguous one (RS5, RS8x) |
| `fund_share_classes` | The **priceable units** of each fund (one row per SEC share class) | composite PK (`proj_id`, `class_name`); `ticker` is `UNIQUE` **and nullable** — it is the holdable/cache-key id while the class still claims it, NULL once another class takes the code — see below |
| `fund_code_claims` | Every code a share class has carried, as Macrotide saw it — **append-only, never deleted** ([ADR 0007](../explanation/decisions/0007-fund-identity-on-the-ledger.md)) | PK (`code_key`, `proj_id`, `class_name`); `source` (`class_refresh` \| `catalog` \| `holding_anchor`), `first_seen` / `last_seen` (when Macrotide saw the claim, not the fund's life). A rename overwrites a class's `ticker` in place and the SEC doesn't republish old codes, so this is the only catalog record that an old code was that fund. `upsertShareClasses` writes it (the code being given up included); a boot pass (`seedCodeClaims`, [lib/db/code-claims.ts](../../lib/db/code-claims.ts)) adds the class table's and catalog's codes and every anchored holding's code, additively. |
| `fund_fees` | Fee history per fund class — derived by the transform from `sec_raw` | source of truth for TER among the derived tables (raw fee payloads live in `sec_raw`) |
| `fund_benchmarks` | Declared benchmark index per fund (factsheet §8.1) — derived by the transform from the nightly bulk sweep | composite PK (`proj_id`, `group_seq`) — a blended benchmark keeps its several weighted rows; the benchmark string names the index, geography, and hedging variant. Drives the derived `fund_catalog` facets `region_focus` / `sector_focus` / `index_family` (benchmark first — fresh signals outrank frozen ones), with the AIMC peer-group snapshot (`aimc_category`; a frozen June-2026 landing from SEC's since-retired v1 API — unpopulated in a fresh clone, see `lib/market/fund-facets.ts`) as a gap-filler and the name gazetteer last; `index_family` additionally falls back to the MASTER fund's name (SEC profile field + `feeder_master_map`) — a feeder invests ≥80% in its single master, so a master named "…S&P 500 ETF" is fact, not inference, while a fund's own marketing name still never claims a family; `region_focus_source` records provenance; unknown stays NULL — see `lib/market/fund-facets.ts` |
| `fund_statistics` | Factsheet risk/return statistics per share class (Sharpe, max drawdown, FX-hedging ratio, tracking error, turnover) — derived by the transform from the nightly bulk sweep | composite PK (`proj_id`, `fund_class_name`); figures parsed from the SEC's string values, verbatim payload stays in `sec_raw` |
| `fund_performance`, `fund_asset_allocation`, `fund_top_holdings`, `fund_portfolio`, `fund_portfolio_asset_type` | Per-fund enrichment depth | ingested behind default-off crawl flags; composite `(proj_id, period)` indexes |
| `feeder_master_map`, `feeder_look_through_holdings` | Feeder-fund → US master look-through | from SEC EDGAR N-PORT |
| `us_securities` | US-listed **stock & ETF** catalog (powers the Explore US segment + Add-holding ticker autofill + the popular-prewarm warm set) | `symbol` PK; `name`, `security_type` (`stock`\|`etf`), `exchange`, `currency` (USD), `status` (`active`\|`delisted`). Seeded nightly from the official, keyless Nasdaq Trader symbol directory (`lib/jobs/refresh-us-securities.ts`) — a single flat file, so no `sec_raw`-style raw landing; a `seen_at` run-marker delist sweep flips rows the latest directory dropped, kept for held-history. **Demand/popularity columns** (`view_count`, `last_viewed_at`, `popularity_score`, `last_scored_at`) drive the instant-on-open warm set: `view_count` bumps on a real detail open (the `[symbol]/view` ping), `popularity_score` is the daily most-actives dollar-volume rank (`lib/jobs/refresh-popular.ts`); the nightly catalog upsert leaves them untouched, so they accumulate. `figi` is the composite **FIGI** (rename-persistent anchor, enriched nightly from OpenFIGI) — a delisted symbol whose FIGI matches an active one is a rename, bridged in the NAV cache (`findUsRenames`/`repointUsNav`). **Index cross-links:** `indices` = comma-joined membership keys for a stock (`sp500,nasdaq100`, from public constituent lists); `tracks_index` = the index an **ETF** tracks (`sp500`, `sector:it`), **derived** (`lib/market/etf-tracking.ts` + `lib/db/queries/etf-tracking.ts`) rather than a curated map, so "own the index" stays comprehensive and self-updating — NULL when no covered index matches (broad S&P 500 / Nasdaq-100 / Dow + the 11 S&P sectors; global/bond indices lack a free constituent list). The derivation reads `holdings_count` (total holdings in the latest filing, before the stored top-N cap): an ETF tracks an index when its top holdings sit inside it AND its total count matches the index size — the count is what tells a full-replication S&P 500 fund (~505) from a total-market fund (~3,600) whose stored top holdings look identical. An ETF's `ter` is its fee before any waiver, as a fraction, from the SEC prospectus filed on `ter_filed_on`; `ter_checked_at` is when SEC was last read for it, found or not. Pricing is NOT here — a held US ticker prices through `market:${symbol}` in `fund_quotes`/`nav_history` |
| `set_securities` | Securities listed on the **Stock Exchange of Thailand** (names a holding, and tells a code apart from a Thai fund or US ticker spelled the same) | `code` PK (`PTT`; a holding stores `PTT.BK`), `name`, `security_type` (`stock`\|`etf`\|`reit`\|`dr`), `status` (`active`\|`delisted`), `source`: `directory` (Twelve Data's keyless list, refreshed with the US catalog) or `yahoo` (absent there, confirmed by the price feed when somebody recorded it, so the directory's delist sweep skips it) |
| `us_dividends`, `stock_splits` | Dividends and splits of US stocks and ETFs (Alpaca) and SET stocks (Yahoo) | Keyed by US symbol or SET ticker; replaced wholesale per symbol by `jobs:refresh-dividends`. `cash_amount` is per share **as declared on that ex-date**, in the listing currency, never adjusted for a later split; `payable_date` is NULL for SET stocks. `ratio` is new shares per old, as a ledger `split` states it |
| `us_etf_holdings`, `security_id_map` | US ETF constituents (SEC N-PORT) + the ISIN/CUSIP→ticker crosswalk that powers look-through | `us_etf_holdings`: per-ETF top-N by weight (`symbol`,`rank` PK; `name`,`cusip`,`isin`,`weight_pct`,`country`,`asset_cat`), replaced wholesale per refresh (`lib/jobs/refresh-etf-holdings.ts`). A holdings file carries CUSIP/ISIN but **no ticker**, so `resolved_symbol` is the constituent's ticker, resolved from those ids via OpenFIGI (`mapIdsToTickers`) and cached in **`security_id_map`** (`id_value`→`ticker`; a `null` ticker records an attempted-but-unmappable id — bond/cash/derivative — so it isn't retried). `lib/jobs/resolve-etf-tickers.ts` resolves + stamps; the holdings refresh re-stamps from cache (cheap). Makes ETF holdings tappable and powers the reverse "held via" list (`getEtfsHoldingSymbol`, indexed on `resolved_symbol`) |

> Cache keys in `fund_quotes`/`nav_history` are the combined `${source}:${ticker}`
> (ticker upper-cased — built by the canonical `quoteCacheKey` in `lib/market/sources.ts`),
> so one table holds quotes from different providers without a schema change.
> See [AGENTS.md § Provider routing](../../AGENTS.md#provider-routing-via-holdingsquote_source).

#### Parent fund vs. share classes

`fund_catalog` is **parent-level** — one row per `proj_id` carries fund-level
metadata (name, AMC, policy, region, feeder relationship). But NAV, fees, tax
wrapper, and distribution policy differ **per share class**, so each priceable
class gets its own row in **`fund_share_classes`**:

| Column | Holds |
|---|---|
| `proj_id` | Parent fund (FK → `fund_catalog`, cascade delete) |
| `class_name` | Raw SEC `fund_class_name` (`"main"` for single-class funds, e.g. `"MDIVA-A"` for multi-class) |
| `ticker` | The **priceable id** — holdable identifier + NAV cache-key tail |
| `class_detail_th` | Raw Thai class detail string |
| `distribution_policy` | `accumulating` \| `dividend` \| NULL (parsed from `class_detail_th`) |
| `investor_type` | `retail` \| `restricted` \| `institutional` \| `insurance` \| NULL. Browse hides `institutional`/`insurance` classes (uninvestable directly), keeps `retail`/NULL, and down-ranks `restricted` (provident/private/special-group — investable in principle, not sold to the public); the fund tools leave all three out; search keeps `institutional`/`insurance` too but demotes them (surface only on a strong/exact match) |
| `tax_incentive_type` | Per-class wrapper: `SSF` \| `SSFX` \| `RMF` \| `ThaiESG` \| `ThaiESGX` \| NULL. The SEC leaves its label blank for many funds (every RMF), so reads fall back to the wrapper named in the fund's official Thai name (`taxWrapperOf`) |
| `isin_code` | Per-class ISIN |
| `current_ter` | Per-class total expense ratio %, derived from `fund_fees`: the rate charged in the open period. The SEC's 0 means "no figure yet", so it reads as NULL ("not published"); the prospectus maximum (`fund_fees.rate_ceiling_pct`) never stands in for it. A multi-class fund's `fund_catalog.current_ter` never does either, as it is another class's fee; only a fund with one class shares its fee with it (`ownFee` in [lib/market/share-class-select.ts](../../lib/market/share-class-select.ts), used by the fund list, holdings, templates and the agent tools alike) |

The **PK is composite `(proj_id, class_name)`** because `class_name` `"main"` is
not unique across funds. The **`ticker` carries the `UNIQUE` index** and is the
single id that `holdings`, search, and the NAV chart key on. It is **derived**:
the parent's `abbr_name` when the SEC class is `"main"` (single-class funds), else
the class code itself (e.g. `MDIVA-A`). Because `ticker` is the cache-key tail of
`${source}:${ticker}`, each share class resolves to its own NAV/quote rows in
`fund_quotes`/`nav_history`.

A ticker is a **current claim, not a permanent property** — Thai fund codes get
reused. A fixed-term fund matures and its code is recycled for the next term, a
fund re-registers under a new `proj_id`, or a single-class fund goes multi-class
and the code moves off its own `"main"` row. This table **never deletes**, so the
previous holder is still there; when a new class claims its code, that row is
**retired** — `ticker` set to NULL — instead of being removed, keeping it valid as
a holdings anchor. NULL is why the column is nullable and why the `UNIQUE` index
still holds (SQLite permits many NULLs). Every read filters retired rows out, so
they are not listable, searchable, or priceable. The SEC lists closed funds
forever, so a reused code reaches the refresh once per fund that ever had it. An
**active fund always wins it over a closed one**, in whatever order they arrive;
between two active or two closed funds it stays with the current owner, and with
no owner it goes to the latest registered (then the highest `proj_id`). A run whose
feed misses the owner's fund leaves the code with it, unless the owner is closed and
the claimant active. A
**cross-fund** handover also
moves the cached NAV under that code to the retired class's own anchor-scoped
ticker (`@<proj_id>/<class_name>`, `retiredClassTicker`), so the new fund starts
a clean series under the code and never inherits the previous fund's price
history; a handover between two classes of the *same* fund keeps it in place.
A holding anchored to a retired row follows its code to the new owner only when
that owner is the same fund (same `proj_id`). A holding never resolves to a
different fund: not when it is re-anchored or rebuilt, not for the NAV pre-warm,
and not for its catalog name and facts (`resolveCatalogSymbol`). Its NAV is read
and fetched under the anchor-scoped ticker instead (`navTickerFor`, used by every
valuation read: the holdings view, analytics, the fold's derived units, the value
series and the quote refresh); the Thai SEC provider fetches that ticker by
`proj_id` and class directly. A retired class publishes no new NAV, so its
series is fetched once in full (whatever range is asked; an empty answer counts
as that one attempt) and then served from the cache; the NAV pre-warm counts a
retired class it can't fetch separately, not as a failure. Rows moved at a
handover that may already be the new fund's are dropped: those dated after the old
fund's cancellation, or from the new fund's inception when that is later than the
old fund's own (an older claimant or a re-registration keeping its inception date
gives no such cut-off). The next read refetches the old fund's history in full by
`proj_id`. If no row survives, the moved quote goes too. Until it has a NAV, such a holding is valued at its last recorded
price, then its average cost (listed in the analytics' `estimatedPrices`); with
neither it counts as unpriced, like any other holding. The live code is always
fetched as the fund that owns it in this table (`primeFromClassTable` in
`lib/market/cache.ts`), since the SEC's lookup by code can answer with the closed
fund.

**Which fund a row is** is read at the fold, never frozen ([ADR 0007](../explanation/decisions/0007-fund-identity-on-the-ledger.md)):
`keyByFund` in `lib/db/queries/fund-positions.ts` resolves every Thai-fund row of a
portfolio under one code, in date order, with the pure rule in
`lib/portfolio/fund-windows.ts`. Each fund under the code gets a window filled from
the evidence in order: the SEC dates (the earlier of `init_date` and `regis_date`, set
aside when before the `proj_id` year or, for a live fund, no later than a closed
fund's start under the code, which is a copied inception), then the fund's own NAV
history, then the `proj_id` year after the previous fund's end; an end is the
`cancel_date`, then the last own NAV day, then the day before the next fund's start.
A live fund renamed away from the code (only the code log says it carried it) ends
there the day before the next fund under the code starts. A window opens 14 days
before the start for the offering period and includes its end day. A row then reads as: a pick the data supports; for a sell, dividend, fee, split
or reinvest, the one fund holding a position; else its date (in an offering overlap
or on a handover day a buy or opening goes to the newer fund, anything else to the
older; before the first fund, the first; after the last, the latest; in a gap, a
subscription to the next fund and anything else to the previous). When two windows
overlap beyond that, or undated funds leave not exactly one live, the row reads as
the live fund (else the latest) and is flagged `needs_pick`.

The fold rewrites each row's ticker to its **position key**, the ticker its fund's
NAV is cached under (`navTickerFor`): the current code, or a retired class's
anchor-scoped ticker once another fund took the code. So two funds under one code
are two positions, each priced and charted on its own, and a renamed fund's rows
under its old and new codes fold as one. A holdings row stores its key in
`position_key` (unique per portfolio) and shows the fund's current code, or the code
its rows were recorded under for an anchor-scoped key; the rebuild writes the fund
the fold resolved, so a corrected date or a fund listed late moves the row, and a
read that finds a folded position with no row rebuilds that portfolio once. Editing
or deleting a holding acts on the rows keyed to its position only. The position
screen opens a holding by its key (`positionRef` in `lib/market/sources.ts`).

The operator can pick the fund (`fundProjId` on a transaction row). The pick is stored on the row it was made on (`fund_proj_id`,
`fund_class_name`). A pick the current data shows impossible (the fund's window
doesn't hold the row's date, and the row doesn't act on a position the fund could
hold) is refused when written, naming the fund's dates (`fundChoices` in
`lib/db/queries/fund-links.ts`). If corrected data later contradicts a stored pick,
the read follows the rule, flags the row `pick_contradicted`, and keeps the pick.
Editing a saved row (`PATCH /api/transactions/[id]`, an agent's `edit_transactions`)
can state a fund, checked the same way, or clear it back to the date rule; History's
editor offers the same switch for a row that needs a pick or whose pick is
contradicted, and the history load carries that row's funds so the switch needs no
second request. A holding with such rows gets an amber dot beside its name in the
holdings list; its position screen says "1 entry needs its fund picked" above its
entries, with a "Pick fund" link that opens the first such row in History's editor;
the row shows the dot and "Pick fund", and its editor says why. Under a shared code, the
agent tools `read_portfolio`, `read_performance` and `read_transactions` name each
holding's or row's fund (Closed or Live) and these flags. The Record sheet shows the fund switch only for a row the dates can't decide, and
every write path reports the fund each row read as and why (`linkedTo`: by the pick,
the position it acts on, or the date), marking a row that needs a pick. A baht-only
buy or Balance of a closed fund whose NAV isn't cached yet keeps its holdings row, so
the quote refresh fetches the NAV, but stays out of the holdings list until it
arrives.

Rows are populated by the same SEC general-info/profiles enumeration that builds
the catalog, de-duped per class — **no extra API calls**. Queries live in
[lib/db/queries/share-classes.ts](../../lib/db/queries/share-classes.ts)
(`upsertShareClasses`, `listShareClassesByProj`, `getShareClassByTicker`);
[lib/market/share-class-select.ts](../../lib/market/share-class-select.ts)'s
`pickDefaultClass` chooses the default class (retail-first, then accumulating).
Why parent and class are split: [explanation/architecture.md § Market data](../explanation/architecture.md#market-data).

**Reading a class.** The fund tools (`find_funds`, `find_cheaper_alternatives`),
the fee check and the look-through all work on classes, in
[lib/db/queries/funds.ts](../../lib/db/queries/funds.ts):

- `resolveFundClass` turns a held or typed code into its class and parent. It goes
  through `resolveCatalogSymbol`, so a holding follows its own anchor. A parent code
  or project id of a multi-class fund names no class, so the main public class stands
  in for it and the result says so (`assumed`).
- **A fee is the class's own or unknown.** The fund tools never show the parent's fee
  for a class that has none published, and a `0` counts as not published. In a
  single-class fund the two are the same fee. The Explore list does fall back to the
  parent's fee.
- `findFundOptions` folds the Explore ranking into one row per fund, led by its
  cheapest public class (or the class a search names), so a fund with ten classes
  takes one slot and no code or fee is lost.
- Classes whose audience isn't the general public are left out of browse results and
  labelled when a search names them. A blank audience is not read as "open to
  everyone": the tools show the SEC's class label and leave the rest to the fund
  company's page.
- `getCheaperAlternatives` compares within one tax wrapper and one asset class, and
  keeps a place for a cheaper class of the held fund. A fund with no `asset_class`
  (nearly always a mixed fund) is compared only with others that have none. When the held
  fund's exact index is known, only funds tracking it qualify; else funds of the same
  master, or of the same region, sector and style. Each result carries its `basis`.
- **The exact index is not `index_family`.** The family is the first index name found in a
  benchmark or master, so equal-weight, momentum and sector funds share the "S&P 500"
  family with the plain index. `trackedIndexOf`
  ([lib/market/tracked-index.ts](../../lib/market/tracked-index.ts)) reads the whole name
  and keeps each variant apart. A held fund carries both as `indexFacts`: `tracks` is proof,
  `family` and `region` are only good for a suggestion.
- The facts beyond the fee (all-in cost, fee rank, hedging, returns, size) are read in
  [lib/db/queries/fund-facts.ts](../../lib/db/queries/fund-facts.ts), always from the
  class's own rows. `fund_catalog.aum` is not the fund's size: for a multi-class fund it is
  one class's, so sizes come from each class's latest `nav_history.net_asset`.

#### Holding metadata ownership

`market.db` is the source of truth for catalog-backed fund metadata. `app.db`
stores user-entered metadata only for unresolved/custom holdings, plus
portfolio-owned fields such as source and color.

| Case | Metadata source | Editable fields | Display/analysis behavior |
|---|---|---|---|
| Known fund: ticker resolves in `fund_share_classes.ticker` or `fund_catalog.abbr_name` | `market.db` | Portfolio/source/color, plus normal ledger edits | Locked fields show catalog data; stale `app.db.holdings` metadata is ignored |
| Unknown/custom holding: no market catalog match | `app.db.holdings` | Metadata fields editable | User-entered metadata is used; missing asset class stays unknown |
| Known becomes unknown after catalog change | `app.db.holdings` | Metadata fields become editable | Next read treats it as custom/unresolved |
| Unknown becomes known after catalog refresh | `market.db` | Catalog-owned fields lock | Next read switches to catalog metadata without copying it into `app.db` |
| Deleted holding | None | N/A | The holding row is deleted, so any stale app metadata disappears with it |

### Kept from earlier versions

The app used to have its own AI chat, a memory of what it learned, and a Markets screen.
Nothing reads or writes these tables any more; they hold the rows already stored, which
stay the user's, count toward their storage limit and are in the backups.

| Table | Holds | Key columns / notes |
|---|---|---|
| `chat_threads` | One row per conversation | `status`, `archived_at`, `deleted_at` (in the trash; nothing purges it now) |
| `chat_messages` | Turns within a thread | `thread_id` (FK, cascade), `role`, `content`, `model`, `attachments` and `cards` (JSON). Also indexed by the `chat_messages_fts` table |
| `user_preferences` | What the chat remembered | `category`, `content`, `source`, `valid_until` (NULL = was active) |
| `memory_links` | Links between two memories | `from_id`, `to_id`, `relation` |
| `user_market_indicators` | The market indicators a user chose to see | `symbol`, `position` |

### Auth (better-auth)

`user`, `session`, `account`, `verification`, and `passkey`. Names match
better-auth's defaults so its Drizzle adapter resolves them without a mapping.
These timestamps are stored as integer epoch-ms (app tables use ISO-8601 text).

The OAuth authorization server for MCP clients adds `jwks` (signing keys),
`oauthClient`, `oauthResource`, `oauthClientResource`, `oauthConsent` (a user's
grant to a client; the MCP route requires a live row on every request),
`oauthRefreshToken`, `oauthAccessToken` (opaque tokens only; JWT access tokens
are never stored) and `oauthClientAssertion`, with the plugins' model names.
Array and JSON fields are stored as JSON text. `mcp_app_key` holds API keys:
`user_id`, `name`, `key_hash` (SHA-256, unique), `start` (first characters for
display), `scopes`, `created_at`, `last_used_at`, `expires_at`, `revoked_at`.
`mcp_change` logs every change a connected app makes: `user_id`, `client_id`,
`client_label`, `tool`, `summary`, `undo` (JSON: what's needed to reverse it),
`created_at`, `undone_at`, `request_hash` (SHA-256 of the tool and its arguments,
for spotting a retried call), `deleted_rows` and `edited_rows` (rows the change
removed or overwrote, for the per-app delete and edit budgets). For an edit or delete, `undo` holds every column of each
row as it was, so undo restores it exactly. See [mcp.md](./mcp.md).

### Multi-user metering

| Table | Holds | Key columns / notes |
|---|---|---|
| `usage` | Per-user daily token usage | Composite PK (`user_id`, `date`); `input_tokens`, `output_tokens` |
| `account_tier` | Per-user tier gating | `tier` (`public`/`trusted`); sets how large the user's daily allowance for reading screenshots is |

### Storage limits

| Table | Purpose | Notes |
|---|---|---|
| `user_storage` | What each account stores | `user_id`, `bytes`: the text in its rows plus a fixed amount per row for indexes and the rest |
| `storage_guard` | The limits in force | One row: `max_user_bytes`, `closed` (set while the database or disk is too full), `version` of the triggers |

Triggers on every table a user fills keep `user_storage` exact and refuse an insert, or an update that adds text, with `storage_full` or `database_full` ([lib/db/storage-limit.ts](../../lib/db/storage-limit.ts)). They are generated from one list of tables and put in place at startup, after migrations; a migration runs with them removed. A new app table must be added to that list or to the test's list of tables that don't count. Deleting, archiving and rebuilding `holdings` are never refused, and the undo record of a delete made by a connected app may go a tenth past the limit. Chats and memories saved by earlier versions still count.

## Ownership & multi-user

The persistent `app.db` is multi-user: most app tables carry a nullable
`user_id` referencing `user.id`, and every signed-in user's rows are stamped with
their id. Request queries scope by `user_id` (`ownedBy`); demo and built-in rows
stay `NULL`, as does everything under `AUTH_DISABLED=1` local dev. Batch jobs
with no request (nightly prewarm, reconcile) read every user's rows. The
evolution is described in
[design principles § single-owner → multi-user](../explanation/design-principles.md#from-single-owner-to-multi-user).

## Relationships (sketch)

```text
user ──< buckets ──< transactions  (the source of truth for positions)
                 ├─▶ holdings  (derived projection of the ledger, rebuilt on write)
                 └──< account_checks  (what a check found; read against the ledger)
user ──< plans
user ──< journal_entries
user ──< model_portfolios
user ──< usage
user ──1 account_tier
holdings.quote_source ──▶ market registry ──▶ fund_quotes / nav_history
```
