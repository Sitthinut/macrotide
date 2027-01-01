# Market data pipeline

*Last updated: 2026-12-31*

How market data gets into `market.db` and stays fresh — the **Thai fund catalog
crawl** (SEC reference data), the **US securities catalog** (Nasdaq directory +
FIGI identity), and the shared **NAV/quote series cache** (prices over time), the
jobs that drive them, and the limits that bound them. This is the mental model for
anyone touching classification, instrument metadata, or historical price/return
charts.

It's an *understanding* doc: it links out to where each fact actually lives
rather than copying it, so the numbers don't drift. The authoritative homes —

- **Provider chain + free-tier quotas + cache-TTL rationale** →
  [auth-and-providers.md § Market data providers](../reference/auth-and-providers.md#market-data-providers-indices--fx--stocks)
  and [§ Cache freshness](../reference/auth-and-providers.md#cache-freshness).
- **Job roster + schedules (UTC) + crawl sizing** →
  [deploy.md § Scheduled jobs](../how-to/deploy.md#scheduled-jobs-systemd-timers).
- **Why market.db is split from app.db, and the two-clock cache** →
  [architecture.md](./architecture.md).
- **Why systemd timers, not in-process cron** →
  [decisions log § Picks](./decisions/README.md#picks) ("Background job
  scheduling").

## Two kinds of flow, one database

`market.db` is fed by **catalog** flows (what instruments exist + what they are)
and one shared **series cache** (how a price moved over time). They share a
database and a nightly cadence but nothing else — different sources, tables, shapes.

```text
                         ┌─────────────────────────────────────────────┐
  Thai SEC Open Data ───▶│  Thai catalog crawl (ELT)                    │
  (mutual-fund API)      │  sec_raw  ──transform──▶  fund_catalog,       │
                         │  (verbatim)               fees, share_classes │
                         └─────────────────────────────────────────────┘
  Nasdaq directory  ────▶┌─────────────────────────────────────────────┐
  (nasdaqtraded.txt)     │  US catalog (parse → upsert) + FIGI identity │
  OpenFIGI (ticker→FIGI) │  us_securities (symbol, figi, popularity…)   │
                         └─────────────────────────────────────────────┘
                         ┌─────────────────────────────────────────────┐
  SEC NAV / TwelveData / │  series cache (write-through, SHARED)        │
  Alpaca / Frankfurter / │  getCachedSeries() ──▶ nav_history,           │
  Yahoo                  │                        fund_quotes            │
                         └─────────────────────────────────────────────┘
```

1. **Thai catalog crawl — *what funds exist and what they are.*** The fund
   universe, fees/TER, AUM, asset-class/risk classification, share classes. Thai
   SEC mutual-fund API only.
2. **US securities catalog — *what's US-listed and its stable identity.*** The
   US stock/ETF universe, exchange, popularity, and the rename-persistent FIGI.
   Nasdaq directory + OpenFIGI.
3. **Series cache — *how a price moved over time.*** Daily NAV (funds), index/FX/
   commodity levels and US stock/ETF closes (`market` symbols), plus the latest
   quote per series. Multi-provider; shared by Thai and US.

Keep them straight: a classification or wrong-name bug is a **catalog** problem; a
short or stale chart is a **series-cache** problem.

## Pipeline 1 — the fund catalog (ELT)

The crawl is **ELT, not ETL**: it lands verbatim SEC payloads in `sec_raw`,
then a separate transform derives the catalog columns.

- `jobs:refresh-catalog` (`refresh-fund-catalog.ts`) — the nightly crawl. Lands
  raw → transforms → `fund_catalog` + fees + AUM. ~10,000–15,000 SEC calls,
  ~15–30 min at the 5,000-calls/300s budget.
- `jobs:transform-catalog` (`transform-catalog.ts`) — re-derive the catalog from
  *already-landed* `sec_raw`. **API-free, runs in seconds, needs no SEC key.**

Why this matters: changing a derived field (a new asset-class rule, a fee fix)
is a **seconds-long transform re-run**, not an 80-minute re-crawl, and endpoints
we don't read yet are still captured in `sec_raw` for later. Asset class /
money-market detection is driven by the SEC `risk-spectrum` RS-code, not
fund-name matching. The catalog of landable endpoints/fields lives in the
[SEC spec repo](https://github.com/Sitthinut/sec-open-data-api-spec).

**Fee coverage is the endpoint's ceiling, not a bug.** The SEC fee endpoint
returns usable fee rows for only a minority of active funds; the rest show as
"no published fee". Wider coverage needs another source, not a crawl fix.

**Checking the fees.** A class's fee is the feed's *charged* total expense, incl. VAT,
never the prospectus maximum. `npm run check:fund-fees` compares it with the total
printed in each fund's published factsheet PDF (RMF and index funds by default, every
open-ended fund with `--all`) and lists gaps over 0.05 percentage points by likely
cause. The fund company files the PDF beside the feed, so the check catches a fee on
the wrong class, a stale or misread row, and a feed filed wrong, but not a mistake the
company made in both. It needs `pdftotext` (Poppler) and reads `MARKET_DB_PATH`: point
it at a copy, since opening a database migrates it.

**What `invest_region` means.** The SEC's flag describes the mandate, and its codes run
out of order: 1 foreign, 2 partly foreign, 3 *no* foreign investment, 4 both. A fund
marked `mixed` may hold only Thai assets today, so `find_funds` says when a domestic
or foreign search left out `mixed` funds.

**Currency hedging.** `fx_hedging_policy` comes from the profile and is stated for almost
every fund that invests abroad. It is the fund's rule, not the hedge in place today: that is
the class-level `fund_statistics.fx_hedging_ratio`, on its factsheet date. Never read
hedging from a fund's name.

**Placeholders.** The factsheet feeds have no "not reported" value. Fund companies send `0`,
`999` or `-214682628100` instead, so read these columns only through
[lib/market/fund-figures.ts](../../lib/market/fund-figures.ts), which returns null for what
can't be told from one: a `0` hedge ratio counts only for a fund that states it doesn't
hedge, a `0` return or drawdown never does, and a `0` buy or sell fee means "not charged"
only where the class's total fee is published. In these tables `start_date` is the
factsheet's as-of date, and `end_date` is null on the current row.

**A fund's start** is `regis_date`, the date its factsheet prints. `init_date` is weeks to
months earlier.

**A master fund's fee.** The Thai feed's total fee leaves out what a master fund charges.
`masterFees` ([lib/db/queries/fund-facts.ts](../../lib/db/queries/fund-facts.ts)) takes it
from `us_securities.ter` when the master is registered in the United States and its name is
that of exactly one listed ETF, or one SEC's filings gave it. That covers about one feeder in
five: most masters are Luxembourg, Irish or Hong Kong funds, which file no US prospectus.
The rest are "not known", never zero.

### What the SEC API doesn't have

Holdings and portfolios come from the SEC v2 endpoints named in the schema
comments (`lib/db/schema/market.ts`). Each of these needs a third-party source:
tracking error against an external index series, bond duration / yield / credit
rating (the ISIN is there, the analytics aren't), and FX-hedge ratios or
derivative positions over time (profiles carry only static hedging-policy text).

### Fund mergers: degrade gracefully, don't auto-migrate

A Thai fund merger liquidates the old fund (a new `proj_id` takes over) and
converts units at a ratio. **Auto-migrating holdings across a merger isn't
feasible**: no machine-readable old-to-new mapping or conversion ratio exists in
the SEC Open API, AIMC, or FundConnext (the exchange's fund platform, whose
feed excludes corporate actions). The SEC profile exposes only `fund_status`
(`Registered`, `IPO`, `Expired`, `Canceled`, `Liquidated`) and `cancel_date`:
no successor field, reason code or ratio. Ratios live only in per-merger PDF
disclosures each fund house publishes. (The SEC spec's "Fund API Mapping (Old vs
New)" is the v1-to-v2 *API* migration, not fund-to-fund.) Only funds of the same
fund house can merge, which narrows candidates but still gives no successor link.

The current behavior is the right automatic one: a merged holding's
ISIN / `(proj_id, class_name)` anchor resolves to the now-inactive fund, keeps
its name and last-known NAV (the quote cache is never pruned), and never
vanishes. The holding row, position page and fund details then flag it as closed
(with the SEC's `cancel_date`), so the holder knows to record the payout or a
switch. The flag reads the bound fund's own `status`, so a fund that only changed
its code, which the anchor follows, is never flagged. A bound holding takes its
facts and closure from that fund, even when a live fund now uses its code; only a
holding not bound yet goes by its code, where a live fund wins over a closed one.

`jobs:refresh-share-classes` runs after the catalog (FK dependency) to populate
the priceable share-class tickers the series cache keys on.

## The US securities catalog (+ FIGI identity)

US stocks & ETFs get their own flat catalog (`us_securities`) — they have no AIMC
peer group, tax wrapper, or share-class structure, so they don't fit the Thai
`fund_catalog`. Fed by two nightly jobs; both are bounded and **non-destructive**
(a delisted symbol is kept, never deleted).

- `jobs:refresh-us-securities` (`refresh-us-securities.ts`) — fetch the official,
  keyless **Nasdaq Trader directory** (`nasdaqtraded.txt`: one flat file, ~12.9k
  symbols with name / exchange / ETF flag), parse → upsert. A `seen_at`
  run-marker flips any symbol the latest directory dropped to `delisted` (kept for
  held history); a returning symbol re-lists. One file, not 20 endpoints — so no
  `sec_raw`-style raw landing.
- **FIGI identity (same job).** Each run also enriches a bounded batch of
  still-unmapped symbols with their **composite FIGI** from OpenFIGI — the
  rename-persistent, openly-licensed (MIT) security id. A held US holding anchors
  on it (`holdings.catalog_figi`), so a ticker rename (FB→META) resolves to the
  current symbol/name at read while the ledger keeps the old code — the US
  analogue of the Thai ISIN/`(proj_id, class_name)` anchor (#235). A delisted
  symbol whose FIGI now belongs to an active one IS a rename: the job bridges the
  NAV cache old→new (`repointUsNav`). OpenFIGI works keyless; `OPENFIGI_API_KEY`
  (free) just makes the backfill faster.
- `jobs:refresh-popular` (`refresh-popular.ts`) — keeps the *popular* US set warm
  so its chart opens instantly. The set is **derived, not hardcoded**: Alpaca's
  most-actives screener → ranked by dollar volume (leveraged/inverse name-filtered)
  → blended with a per-symbol demand counter (real detail opens) → top-N warmed
  nightly, stale scores decayed.

US **prices** ride the shared series cache below (not a US store): a held US
ticker prices through `market:${symbol}` via the Twelve Data → Alpaca → Yahoo
chain. Held US holdings + the demand/popular set warm through it; there is
deliberately **no whole-US-catalog NAV prewarm** (12.9k symbols would blow the
free quotas and bloat the append-only `nav_history`).

## SET-listed securities

Stocks, REITs, ETFs and depositary receipts on the Stock Exchange of Thailand have a
small catalog of their own (`set_securities`: code, name, type).

- **The code.** People give the plain code (`PTT`); the ledger stores the code plus
  `.BK` (`PTT.BK`), the suffix the price feed uses. That keeps the currency (baht), the
  price series and the position apart from a US ticker or Thai fund spelled the same. The
  app shows the plain code, as a broker does, and adds which market only when the user
  holds the same code twice ([`symbolLabels`](../../lib/portfolio/symbol-label.ts));
  connected apps get the stored ticker.
- **Shared codes.** About 200 SET codes are also US tickers (`TOP`, `AP`), and a few are
  Thai fund codes. [`resolveListings`](../../lib/db/queries/listed-codes.ts) settles one
  by the position the portfolio already holds, what the caller says, or the foreign
  currency a connected app states; otherwise it refuses the row and names the choices.
  A broker sync can't ask, so it keeps the row as before and reports the code
  (`unclearCodes`).
- **The directory** is Twelve Data's reference list, which needs no key; the exchange's
  own is behind bot protection. `jobs:refresh-us-securities` refreshes it after the US
  one. It lacks infrastructure funds and the newest listings: a code no catalog knows is
  asked about at the price feed once, when somebody types or records it.
- **Class and region** come only from what the listing states. A share is Thai equity
  and a property trust is Thai alternative. An ETF or a depositary receipt whose name
  doesn't say what it holds stays unclassified.
- **Prices** ride the shared series cache below through Yahoo, warmed to `max` for held
  ones by `jobs:refresh-market`; see
  [auth-and-providers.md](../reference/auth-and-providers.md#market-data-providers-indices--fx--stocks)
  for the backup and what happens when Yahoo refuses.

## Dividends and splits

`jobs:refresh-dividends` stores the dividends and splits of every US and SET stock in
anyone's ledger, sold ones included, then of the most popular US ones. US history comes
from Alpaca (five years, with payment dates), SET history from Yahoo (full, ex-dates
only). Amounts are kept as declared on their ex-date. An empty answer never replaces a
payer's history. They feed a stock's detail page and the
[missing-dividends check](./balances-and-history.md#dividends-you-may-have-missed).

## Pipeline 2 — the NAV/quote series cache

Every price series flows through **`getCachedSeries(source, ticker, range)`**
([lib/market/cache.ts](../../lib/market/cache.ts)) — the single read/write-
through path shared by fund-detail charts, the screener, the portfolio
value/return chart, and the prewarm job. Its behaviour:

- **24h freshness TTL** (`CACHE_TTL_MS`). A symbol refetches at most once a day.
  The window is set by **provider quotas, not how often prices move** — FMP
  ~250/day, EODHD ~20/day, and keyless Yahoo 429s from datacenter IPs, so a
  shorter TTL would blow the quotas. (See the linked § Cache freshness for the
  full rationale; this is load-bearing — don't shorten the TTL without a
  higher-quota provider.)
- **Depth-aware.** Each key records the deepest range fetched
  (`fund_quotes.deepest_range`). A request *wider* than what's stored (e.g.
  "All" on a fund only ever pulled at 6mo) falls through to a refetch and
  deepens the series, even while the quote is still fresh.
- **Provider fallback** per the chain in auth-and-providers — keyed real-index
  source first, keyless fallback next — so one upstream's outage doesn't blank a
  symbol. A failed upstream is negatively cached for 3 min (`FAIL_BACKOFF_MS`)
  and the last good value is served stale rather than blanked.

### Invariant: `nav_history` is upsert-only, never time-pruned

Writes upsert on `(ticker, date)`. A refetch fetches a *window* and corrects
those days in place; older rows outside the window stay. **Never add a
time-based retention sweep or a delete-then-replace** — that destroys history
the depth-aware path worked to accumulate. AUM (`net_asset`) rides in the same
SEC NAV row, so it costs no extra fetch.

### Freshness vs coverage — two jobs, kept distinct

The cache is filled lazily on first open, plus two background jobs that exist
for **different reasons** (don't merge them):

| Job | Reason | Scope |
|---|---|---|
| `jobs:refresh-market` | **Freshness** | NAV for *held* positions + the USD/THB rate only. Small daily timer. |
| `jobs:prewarm-nav` | **Coverage** | NAV/AUM for *every registered fund* (~2,300), at `range: "max"`. Heavy one-off backfill + optional daily append. |

Prewarm is why the screener's return/size columns and a cold fund-detail open
read deep history instantly instead of paying an ~8s cold fetch. It reuses `getCachedSeries`, so re-runs are cheap (fresh+deep keys serve
from cache) and the daily append uses `range: "1mo"` while keeping prior depth.

## Coverage limits — what is and isn't deep

Knowing the *gaps* matters as much as the mechanics, especially for anything
touching the portfolio "All" chart:

- **Thai mutual funds → deep.** `prewarm-nav` warms the whole registered
  universe to **SEC's depth cap of ~5.4 years** (~1,310 daily points; this is
  the SEC daily-NAV floor, not fund inception). For funds, ~5.4y is effectively
  the ceiling without another source.
- **Held non-fund positions → deep, proactively.** A `market`-sourced holding
  (a foreign ETF, gold, an index held as a position) has no coverage job of its
  own (prewarm is Thai-fund-only), so the **freshness** job (`refresh-market`)
  warms *held* `market` refs to `max` — distinct from held funds,
  which stay shallow. The portfolio "All" chart is then deep on first open with
  no cold on-demand backfill, bounded only by that provider's free-tier history.
  This doesn't breach the freshness/coverage boundary: the boundary is *scope*
  (never enumerate the catalog), not depth — held refs are still only what's
  tracked.
- **US stocks & ETFs → held + popular deep, long tail lazy.** Held US positions
  warm to `max` via `refresh-market` (they're `market`-sourced) like any held
  non-fund ref; the *popular* set (most-traded + demanded) is warmed nightly by
  `refresh-popular` so a common chart opens instantly; the ~12.9k-symbol long tail
  fills lazily on first open (one ~1–2s cold fetch, then cached). There is no
  whole-US-catalog prewarm — the free quotas and the append-only `nav_history`
  rule it out.
- **ETF holdings + "held via" → widen over nights, not instant.** An ETF's SEC
  N-PORT constituents — and the reverse "which ETFs hold this stock" list plus the
  derived asset-class / exposure-region it powers — come from a bounded nightly
  holdings pass (`refresh-etf-holdings`, most-popular ETFs first, advancing through
  the catalog on successive runs); a cold ETF also JIT-fills its own holdings on
  first detail open. So a popular stock's held-via lands within a night or two, but
  a stock held *only* by ETFs not yet ingested shows none until coverage reaches
  them — there's no per-stock on-demand fetch (the reverse index is a byproduct of
  ingesting ETFs forward, then resolving each constituent's CUSIP/ISIN→ticker via
  `resolve-etf-tickers`; see the data model).
- **ETF fees → feeder funds' masters first, then the rest over weeks.** The same nightly
  run has a second pass (`lib/jobs/refresh-etf-fees.ts`) that reads each US ETF's yearly fee
  from its SEC prospectus: the total before any fee waiver, from the newest yearly filing
  (485BPOS) or supplement (497) that tags the fund's own share class. It picks its own ETFs,
  so one whose holdings can't be read still gets a fee, and reads each again after 30 days.
  What SEC's tags don't give stays not known: unit trusts (SPY, DIA), commodity pools and
  metal or coin trusts file no tagged fee table, a few new ETFs aren't in SEC's ticker
  list, and SEC extracts no data from the very largest filings (an older one's fee never
  stands in). A feeder is matched to its master by name, among US-registered masters only; an ETF
  renamed on its own needs a line in `ETF_BY_OTHER_NAME` (`lib/market/fund-names.ts`),
  checked against the name in SEC's filings.
- **FX rides the held-NAV warm.** THB↔USD conversion history comes from Frankfurter
  (keyless, ECB-backed, deep to 1999), so it never bottlenecks a blended "All" chart.
  The `refresh-market` freshness job warms each held foreign currency's `=X` series to
  `max` alongside the held NAV — so a foreign holding's baht chart and its trade-date
  cost-basis conversion are a cache hit on first open (not a cold FX fetch), and a
  Frankfurter blip serves the last-good rate instead of dropping the holding. A USD
  position needs only USD→THB (`THB=X`); a non-USD currency adds its USD cross series.
- **Benchmark comparison → deep, total-return.** Comparing the portfolio against
  an index needs a purpose-built **total-return** series, not the display-only
  price indices above: a price index would understate the benchmark and flatter
  the dividend-reinvesting portfolio line. A small curated set of tracking-ETF
  proxies (global / US / developed-ex-US / EM, plus a Thai proxy) is warmed under
  the dedicated **`benchmark_tr`** source as dividend-reinvested **adjusted
  close** (Twelve Data `adjust=all`, ~20y deep) by `jobs:prewarm-benchmark`, so a
  comparison overlay can render like-for-like across the full "All" range. The
  source is deliberately not a holdable `quote_source` — it only namespaces the
  cache rows (`benchmark_tr:ACWI`) and routes the adjusted provider.

The demo is exempt from this gap: it ships a self-contained committed history
fixture and never depends on the crawl. A real account must never be shown
synthetic data as its own returns.

## Where to look

| You're changing… | Start in |
|---|---|
| Fund classification / fees / metadata | the transform (`transform-catalog.ts`), then re-run `jobs:transform-catalog` |
| The US securities catalog / FIGI identity / ticker renames | `refresh-us-securities.ts`, [lib/market/figi.ts](../../lib/market/figi.ts), `lib/db/queries/us-securities.ts` |
| The SET catalog / which security a code means | [lib/market/set-directory.ts](../../lib/market/set-directory.ts), `lib/db/queries/listed-codes.ts` |
| Stock dividends and splits | `refresh-dividends.ts`, `lib/db/queries/us-dividends.ts` |
| The instant-popular US warm set | `refresh-popular.ts`, [lib/market/screener.ts](../../lib/market/screener.ts) |
| A new SEC field not yet landed | the crawl's `sec_raw` landing (`refresh-fund-catalog.ts`) |
| Price-series freshness, depth, or fallback | [lib/market/cache.ts](../../lib/market/cache.ts) |
| Provider chain / a new market provider | [lib/market/providers/](../../lib/market/providers), then [auth-and-providers.md](../reference/auth-and-providers.md#market-data-providers-indices--fx--stocks) |
| Coverage backfill (NAV history depth) | `jobs:prewarm-nav` (`prewarm-nav.ts`); held non-fund positions warm via `jobs:refresh-market` |
| Benchmark comparison series (total-return) | `jobs:prewarm-benchmark` (`prewarm-benchmark.ts`), the `benchmark_tr` source |
| Job schedules / one-shot containers | [deploy.md § Scheduled jobs](../how-to/deploy.md#scheduled-jobs-systemd-timers) |
