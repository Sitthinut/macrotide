// Rebuilds data/verify/ from scratch: the demo's made-up portfolios, plus the cases that
// have broken figures before, each in a portfolio named for it.
//   npm run verify:data -- [market.db to copy the fund catalog from]
// Every holding gets made-up prices up to today. With old or missing ones, screens fall
// back on different prices and disagree for no real reason.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { VERIFY_DIR } from "./paths";

const DAY = 86_400_000;
const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);

type Point = { date: string; value: number };

/** Weekday prices that wander a little and end near `last`, from before the demo's first trade. */
function madeUpSeries(last: number): Point[] {
  const out: Point[] = [];
  for (let ago = 2000; ago >= 0; ago--) {
    const date = day(ago);
    if ([0, 6].includes(new Date(date).getUTCDay())) continue;
    const value = last * (1 - ago / 5000) * (1 + 0.02 * Math.sin(ago / 9 + 1));
    out.push({ date, value: Number(value.toFixed(4)) });
  }
  return out;
}

const pctSince = (series: Point[], from: Point | undefined) => {
  const last = series.at(-1);
  return last && from ? (last.value / from.value - 1) * 100 : null;
};

async function main() {
  const source = path.resolve(process.argv[2] ?? "data/market.db");
  if (process.argv[2] && !existsSync(source)) throw new Error(`${source} doesn't exist.`);
  rmSync(VERIFY_DIR, { recursive: true, force: true });
  mkdirSync(VERIFY_DIR, { recursive: true });
  if (existsSync(source)) {
    const from = new Database(source, { readonly: true });
    await from.backup(path.join(VERIFY_DIR, "market.db"));
    from.close();
  }

  const { appDb, appSqlite, marketDb, marketSqlite } = await import("@/lib/db/client");
  const { runWithDbContext } = await import("@/lib/db/context");
  const { seedDemoData } = await import("@/lib/mock/demo-seed");
  const { DEMO_HOLDING_HISTORY } = await import("@/lib/mock/demo-history");
  const { demoHoldingSeries } = await import("@/lib/mock/demo-history-read");
  const { BENCHMARK_TR_OPTIONS } = await import("@/lib/market/benchmark-options");
  const { quoteCacheKey } = await import("@/lib/market/sources");
  const { createBucket } = await import("@/lib/db/queries/buckets");
  const { setAccountEarmark } = await import("@/lib/db/queries/earmarks");
  const { rebuildHoldingsForBucket } = await import("@/lib/db/queries/project-holdings");
  const { postBody, recordTransactions } = await import("@/lib/portfolio/record-transactions");

  const add = (id: string, name: string, rows: object[]) => {
    createBucket({ id, name, icon: "wallet", color: "#3b82f6", brokerage: "Demo Broker" });
    recordTransactions(id, postBody.parse({ bucketId: id, transactions: rows }).transactions);
    rebuildHoldingsForBucket(id);
  };
  const fund = { quoteSource: "thai_mutual_fund" };

  const clear = marketSqlite.prepare("DELETE FROM nav_history WHERE ticker = ?");
  const price = marketSqlite.prepare(
    "INSERT INTO nav_history (ticker, date, nav) VALUES (?, ?, ?)",
  );
  const quote = marketSqlite.prepare(
    `INSERT OR REPLACE INTO fund_quotes
       (ticker, nav, d1_pct, ytd_pct, y1_pct, updated_at, deepest_range)
     VALUES (?, ?, ?, ?, ?, ?, 'max')`,
  );
  const prices = new Map<string, Point[]>([
    [quoteCacheKey("market", "VOO"), madeUpSeries(560)],
    [quoteCacheKey("market", "AAPL"), madeUpSeries(210)],
    [quoteCacheKey("market", "THB=X"), madeUpSeries(33)],
  ]);
  for (const b of BENCHMARK_TR_OPTIONS)
    prices.set(quoteCacheKey(b.source, b.ticker), madeUpSeries(100));
  for (const key of Object.keys(DEMO_HOLDING_HISTORY)) {
    prices.set(key, demoHoldingSeries(key) ?? []);
  }
  marketSqlite.transaction(() => {
    for (const [key, series] of prices) {
      const last = series.at(-1);
      if (!last) continue;
      clear.run(key);
      for (const p of series) price.run(key, p.date, p.value);
      const d1 = pctSince(series, series.at(-2));
      const ytd = pctSince(
        series,
        series.find((p) => p.date >= `${day(0).slice(0, 4)}-01-01`),
      );
      const y1 = pctSince(
        series,
        series.find((p) => p.date >= day(365)),
      );
      quote.run(key, last.value, d1, ytd, y1, new Date().toISOString());
    }
  })();

  /** A trade at that day's made-up price, so a return never starts with a false jump. */
  const trade = (kind: "buy" | "sell", ticker: string, ago: number, units: number) => {
    const tradeDate = day(ago);
    const series = prices.get(quoteCacheKey("thai_mutual_fund", ticker)) ?? [];
    const nav = series.filter((p) => p.date <= tradeDate).at(-1)?.value;
    if (!nav) throw new Error(`No made-up price for ${ticker} on ${tradeDate}.`);
    return { ...fund, kind, tradeDate, ticker, units, amount: Number((units * nav).toFixed(2)) };
  };

  const ctx = { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner" };
  await runWithDbContext({ ...ctx, userId: null }, () => {
    // Opening the database added the built-in templates, and the demo data brings its own.
    appSqlite.exec("DELETE FROM model_portfolios");
    seedDemoData(appDb);

    // "Main" holds this fund, and a cash account with this name, too.
    add("edge-shared", "Shared names", [
      trade("buy", "K-WORLDX", 300, 1000),
      { kind: "cash_balance", tradeDate: day(300), ticker: "SCB Savings", value: 20000, amount: 0 },
      { kind: "cash_balance", tradeDate: day(30), ticker: "scb savings", value: 25000, amount: 0 },
    ]);

    add("edge-reserved", "Only reserved cash", [
      { kind: "cash_balance", tradeDate: day(200), ticker: "Rainy Day", value: 50000, amount: 0 },
    ]);
    setAccountEarmark({ bucketId: "edge-reserved", ticker: "Rainy Day", amount: null });

    const custom = { ticker: "Example Gold Bar", quoteSource: "manual" };
    add("edge-odd", "Sold, custom, and value only", [
      trade("buy", "1DIV", 400, 500),
      trade("sell", "1DIV", 100, 500),
      { ...custom, kind: "buy", tradeDate: day(350), units: 2, pricePerUnit: 30000, amount: 60000 },
      { ...custom, kind: "buy", tradeDate: day(50), units: 1, pricePerUnit: 40000, amount: 40000 },
      {
        ...fund,
        kind: "opening",
        tradeDate: day(250),
        ticker: "K-FIXED",
        value: 30000,
        amount: 0,
      },
    ]);

    // Picked from the catalog, so it really has closed, and no open fund has taken its code.
    const closed = marketSqlite
      .prepare(
        `SELECT c.abbr_name AS code, max(n.date) AS last FROM fund_catalog c
         JOIN nav_history n ON n.ticker = 'thai_mutual_fund:' || upper(c.abbr_name)
         WHERE c.status = 'inactive' AND c.cancel_date IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM fund_catalog o WHERE o.status <> 'inactive'
             AND upper(o.abbr_name) = upper(c.abbr_name))
           AND NOT EXISTS (SELECT 1 FROM fund_share_classes s WHERE s.proj_id <> c.proj_id
             AND upper(s.ticker) = upper(c.abbr_name))
         GROUP BY c.proj_id HAVING count(*) > 100 ORDER BY last DESC LIMIT 1`,
      )
      .get() as { code: string; last: string } | undefined;
    if (closed) {
      const row = { kind: "buy", tradeDate: closed.last, ticker: closed.code, amount: 10000 };
      add("edge-closed", "Closed fund", [{ ...fund, ...row }]);
    } else {
      console.log("No closed fund with prices in market.db, so that case is missing.");
    }
  });
  console.log(`Sample data is in ${VERIFY_DIR}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
