// Stocks listed on the Stock Exchange of Thailand, recorded by plain code: which security
// a code means when others use it, what a holding of one shows, and what happens when the
// price feed refuses. Synthetic codes; the network is stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestDbContext } from "@/tests/db-helpers";

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
const ctx = () => {
  if (!h.ctx) throw new Error("test DB context not set");
  return h.ctx;
};
vi.mock("@/lib/api/with-db", () => ({
  withDb: async <T>(fn: (c: unknown) => T | Promise<T>) => {
    const { runWithDbContext } = await import("@/lib/db/context");
    return runWithDbContext(ctx(), () => fn(ctx()));
  },
}));

import { PATCH as editHolding } from "@/app/api/holdings/[id]/route";
import { POST as addHolding } from "@/app/api/holdings/route";
import { GET as quoteSource } from "@/app/api/quote-source/route";
import { GET as searchSet } from "@/app/api/set-securities/route";
import { PATCH as patchTxn } from "@/app/api/transactions/[id]/route";
import { POST } from "@/app/api/transactions/route";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import { learnSetCodes } from "@/lib/db/queries/listed-codes";
import { upsertSetSecurities } from "@/lib/db/queries/set-securities";
import { getUsSecurityDetail } from "@/lib/db/queries/us-detail";
import { setDividends } from "@/lib/db/queries/us-dividends";
import { upsertUsSecurities } from "@/lib/db/queries/us-securities";
import { fundCatalog, fundQuotes, fundShareClasses, navHistory } from "@/lib/db/schema";
import { refreshSetSecurities } from "@/lib/jobs/refresh-set-securities";
import { getCachedSeries } from "@/lib/market/cache";
import { adaptPortfolios } from "@/lib/portfolio/adapter";
import { holdingCategoryLabel, holdingGeography } from "@/lib/portfolio/holding-taxonomy";

const run = <T>(fn: () => T): T => runWithDbContext(ctx(), fn) as T;

async function post(rows: Record<string, unknown>[], bucketId = "b1") {
  const res = await POST(
    new Request("http://localhost/api/transactions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bucketId,
        transactions: rows.map((r) => ({ tradeDate: "2025-06-02", kind: "buy", ...r })),
      }),
    }),
  );
  return { status: res.status, body: await res.json() };
}
const tickers = () => run(() => listHoldings().map((x) => x.ticker));

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => {
    createBucket({
      id: "b1",
      name: "Core",
      typeLabel: "Free",
      icon: "○",
      color: "#3b82f6",
      brokerage: "EXAMPLE",
    });
    upsertSetSecurities(
      [
        { code: "EXTH", name: "Example Thailand PCL", securityType: "stock" },
        { code: "DUAL", name: "Dual Thai Oil PCL", securityType: "stock" },
        { code: "FNDX", name: "Fund Clash PCL", securityType: "stock" },
        { code: "TRIO", name: "Trio Thailand PCL", securityType: "stock" },
        { code: "EXRT", name: "Example Leasehold REIT", securityType: "reit" },
        { code: "EXUS80", name: "Example Inc. Depositary Receipt", securityType: "dr" },
      ],
      "2026-01-01",
    );
    upsertUsSecurities(
      [
        { symbol: "DUAL", name: "Dual Financial Inc. - Common Stock", securityType: "stock" },
        { symbol: "TRIO", name: "Trio Inc. - Common Stock", securityType: "stock" },
      ],
      "2026-01-01",
    );
  });
  const market = ctx().marketDb;
  for (const [projId, ticker] of [
    ["P1", "FNDX"],
    ["P2", "TRIO"],
  ]) {
    market
      .insert(fundCatalog)
      .values({ projId, abbrName: ticker, englishName: `Example Fund ${ticker}` })
      .run();
    market.insert(fundShareClasses).values({ projId, className: "main", ticker }).run();
  }
});
afterEach(() => vi.unstubAllGlobals());

describe("a plain code", () => {
  it("is recorded as the Thai stock when nothing else uses it", async () => {
    const { status, body } = await post([{ ticker: "exth", units: 100, amount: 3000 }]);
    expect(status).toBe(201);
    expect(body.inserted[0]).toMatchObject({ ticker: "EXTH.BK", quoteSource: "market" });
    expect(body.listedAs).toMatchObject([
      { ticker: "exth", recordedAs: "EXTH.BK", because: "only", also: [] },
    ]);
  });

  it("is refused with the choices when a US ticker or a Thai fund has it too", async () => {
    for (const [ticker, other] of [
      ["DUAL", "Dual Financial Inc. (US-listed DUAL)"],
      ["FNDX", "the Thai fund FNDX"],
    ]) {
      const { status, body } = await post([{ ticker, units: 1, amount: 100 }]);
      expect(status).toBe(400);
      expect(body.error).toBe("fund_choice");
      expect(body.message).toContain(other);
      expect(body.message).toContain(`${ticker}.BK`);
    }
    expect(tickers()).toEqual([]);
  });

  it("goes where the caller says; a currency the form guessed says nothing", async () => {
    const said = async (row: Record<string, unknown>) =>
      (await post([{ units: 1, amount: 100, ...row }])).body.inserted[0].ticker;
    expect(await said({ ticker: "DUAL", listedOn: "SET" })).toBe("DUAL.BK");
    expect(await said({ ticker: "FNDX", listedOn: "fund" })).toBe("FNDX");
    h.ctx?.appSqlite.exec("DELETE FROM transactions");
    const guessed = { ticker: "DUAL", units: 1, amount: 100, tradeCurrency: "USD", fxToThb: 34 };
    expect((await post([guessed])).status).toBe(400);
    expect(await said({ ...guessed, listedOn: "US" })).toBe("DUAL");
  });

  it("keeps a US pick from the Thai fund of the same code, then and on later rows", async () => {
    const source = async (row: Record<string, unknown>) =>
      (await post([{ ticker: "TRIO", units: 1, amount: 100, ...row }])).body.inserted[0];
    const first = await source({ listedOn: "US" });
    expect(first).toMatchObject({ ticker: "TRIO", quoteSource: "market" });
    expect(await source({})).toMatchObject({ ticker: "TRIO", quoteSource: "market" });
    const res = await patchTxn(
      new Request("http://localhost/api/transactions/1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tradeDate: "2025-06-02",
          kind: "buy",
          ticker: "TRIO",
          units: 2,
          amount: 100,
          quoteSource: "market",
        }),
      }),
      { params: Promise.resolve({ id: String(first.id) }) },
    );
    expect((await res.json()).quoteSource).toBe("market");
  });

  it("isn't settled by a cash account's name, or saved when it isn't on the SET", async () => {
    await post([{ ticker: "DUAL", kind: "deposit", amount: 100 }]);
    expect((await post([{ ticker: "DUAL", units: 1, amount: 100 }])).status).toBe(400);
    const { status, body } = await post([
      { ticker: "NEWCO", units: 1, amount: 100, listedOn: "SET" },
    ]);
    expect(status).toBe(400);
    expect(body.message).toContain("isn't a code Macrotide knows");
  });

  it("joins the one the portfolio already holds, and says what else it could be", async () => {
    await post([{ ticker: "DUAL.BK", units: 10, amount: 500 }]);
    const { body } = await post([{ ticker: "DUAL", kind: "sell", units: 4, amount: 240 }]);
    expect(body.inserted[0].ticker).toBe("DUAL.BK");
    expect(body.listedAs[0]).toMatchObject({ because: "held" });
    expect(body.listedAs[0].also).toEqual(["Dual Financial Inc. (US-listed DUAL)"]);
    expect(run(() => listHoldings())[0].units).toBe(6);
  });

  it("keeps US stocks, cash accounts and self-priced assets as they were", async () => {
    const { body } = await post([
      { ticker: "EXTH", kind: "deposit", amount: 100, quoteSource: "cash" },
      { ticker: "EXTH", units: 1, amount: 100, quoteSource: "manual" },
      { ticker: "OTHER", units: 1, amount: 100 },
    ]);
    expect(body.inserted.map((t: { ticker: string }) => t.ticker)).toEqual([
      "EXTH",
      "EXTH",
      "OTHER",
    ]);
  });
});

describe("the forms", () => {
  const sources = async (list: string) =>
    (await quoteSource(new Request(`http://localhost/api/quote-source?tickers=${list}`))).json();

  it("learn that a plain code is a Thai stock, priced in baht", async () => {
    vi.stubGlobal("fetch", async () => new Response("no", { status: 429 }));
    expect(await sources("EXTH,EXTH.BK,DUAL,FNDX")).toEqual({
      EXTH: "market:SET",
      "EXTH.BK": "market",
      DUAL: "market",
      FNDX: "thai_mutual_fund",
    });
  });

  it("find it by code or name, the exact code first", async () => {
    const find = async (q: string) =>
      (
        await (
          await searchSet(new Request(`http://localhost/api/set-securities?query=${q}`))
        ).json()
      ).items.map((i: { ticker: string }) => i.ticker);
    expect(await find("ex")).toEqual(["EXRT.BK", "EXTH.BK", "EXUS80.BK"]);
    expect(await find("thai oil")).toEqual(["DUAL.BK"]);
    expect(await find("%25")).toEqual([]);
  });
});

describe("a holding's code", () => {
  const req = (method: string, body: unknown) =>
    new Request("http://localhost/api/holdings", {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("is settled the same way when added or changed directly", async () => {
    const add = (ticker: string) => addHolding(req("POST", { bucketId: "b1", ticker, units: 5 }));
    const added = await (await add("EXTH")).json();
    expect(added).toMatchObject({ ticker: "EXTH.BK", quoteSource: "market", units: 5 });
    const shared = await add("DUAL");
    expect(shared.status).toBe(400);
    expect((await shared.json()).error).toBe("listing_choice");

    const params = { params: Promise.resolve({ id: String(added.id) }) };
    const moved = await (await editHolding(req("PATCH", { ticker: "exrt" }), params)).json();
    expect(moved).toMatchObject({ ticker: "EXRT.BK", units: 5 });
    expect((await editHolding(req("PATCH", { ticker: "DUAL" }), params)).status).toBe(400);
    const source = { ticker: "EXTH.BK", quoteSource: "thai_mutual_fund" };
    expect(await (await editHolding(req("PATCH", source), params)).json()).toMatchObject({
      ticker: "EXTH.BK",
      quoteSource: "market",
    });
    await editHolding(req("PATCH", { ticker: "EXRT" }), params);
    const kept = await (await editHolding(req("PATCH", { units: 7 }), params)).json();
    expect(kept).toMatchObject({ ticker: "EXRT.BK", units: 7 });
  });

  it("is settled when a ledger row's code is corrected, and left alone otherwise", async () => {
    const { body } = await post([{ ticker: "WRONG", units: 1, amount: 100 }]);
    const id = String(body.inserted[0].id);
    const patch = async (over: Record<string, unknown>) =>
      patchTxn(
        req("PATCH", {
          tradeDate: "2025-06-02",
          kind: "buy",
          ticker: "WRONG",
          units: 1,
          amount: 100,
          quoteSource: "market",
          ...over,
        }),
        { params: Promise.resolve({ id }) },
      );
    expect((await patch({ ticker: "DUAL" })).status).toBe(400);
    expect((await patch({ ticker: "DUAL", listedOn: "US" })).status).toBe(200);
    expect(tickers()).toEqual(["DUAL"]);
    // The row keeps its code: no choice to make again.
    expect((await patch({ ticker: "DUAL", amount: 120 })).status).toBe(200);
    expect((await patch({ ticker: "EXTH" })).status).toBe(200);
    expect(tickers()).toEqual(["EXTH.BK"]);
  });
});

describe("a holding", () => {
  it("shows the listing's name, class and region, valued in baht", async () => {
    await post([
      { ticker: "EXTH", units: 100, amount: 3000 },
      { ticker: "EXRT", units: 100, amount: 1000 },
      { ticker: "EXUS80", units: 100, amount: 1000 },
    ]);
    const db = ctx().marketDb;
    db.insert(fundQuotes)
      .values({ ticker: "market:EXTH.BK", nav: 32, updatedAt: "2026-01-02T00:00:00Z" })
      .run();
    const quotes = [{ ticker: "market:EXTH.BK", nav: 32, d1Pct: null, ytdPct: null, y1Pct: null }];
    const [p] = adaptPortfolios(
      [{ id: "b1", name: "Core" }] as never,
      run(() => listHoldings()) as never,
      quotes as never,
      undefined,
      { USD: 34 },
    );
    const seen = p.holdings.map((x) => [
      x.ticker,
      x.name,
      holdingCategoryLabel(x),
      holdingGeography(x),
      x.region,
    ]);
    expect(seen).toEqual([
      ["EXRT.BK", "Example Leasehold REIT", "Alternative", "Thailand", "Thailand"],
      ["EXTH.BK", "Example Thailand PCL", "Equity", "Thailand", "Thailand"],
      ["EXUS80.BK", "Example Inc. Depositary Receipt", "Equity", "Foreign", "Foreign"],
    ]);
    expect(p.holdings[1].value).toBe(3200);
  });
});

describe("a dividend yield", () => {
  it("counts dividends from before a split in today's shares", () => {
    run(() => {
      setDividends(
        "EXTH.BK",
        [
          { exDate: "2026-02-10", cashAmount: 4 },
          { exDate: "2026-09-10", cashAmount: 0.35 },
        ].map((d) => ({ ...d, payableDate: null, recordDate: null, special: false })),
        "2026-12-01",
        [{ exDate: "2026-04-20", ratio: 10 }],
      );
      ctx()
        .marketDb.insert(navHistory)
        .values({ ticker: "market:EXTH.BK", date: "2026-11-30", nav: 75 })
        .run();
      const detail = getUsSecurityDetail("EXTH.BK", { today: "2026-12-01" });
      expect(detail?.dividends.trailingYield).toBeCloseTo(0.75 / 75, 6);
      expect(detail?.security).toMatchObject({ currency: "THB", exchange: "SET" });
    });
  });
});

describe("when the price feed", () => {
  const chart = (closes: number[], price: number) =>
    JSON.stringify({
      chart: {
        result: [
          {
            meta: {
              symbol: "EXTH.BK",
              currency: "THB",
              exchangeName: "SET",
              regularMarketPrice: price,
            },
            timestamp: closes.map((_, i) => Date.UTC(2026, 0, 5 + i, 3) / 1000),
            indicators: { quote: [{ close: closes }] },
          },
        ],
      },
    });

  it("refuses, the last known price and its date stay", async () => {
    vi.stubGlobal("fetch", async () => new Response(chart([30, 31], 31)));
    await run(() => getCachedSeries("market", "EXTH.BK", "1mo", "1d", true));
    const before = ctx().marketDb.select().from(fundQuotes).all();
    vi.stubGlobal("fetch", async () => new Response("blocked", { status: 403 }));
    const again = await run(() => getCachedSeries("market", "EXTH.BK", "1mo", "1d", true));
    expect(again.quote?.price).toBe(31);
    expect(ctx().marketDb.select().from(fundQuotes).all()).toEqual(before);
  });

  it("sends a zero, neither the zero nor a made-up price is stored", async () => {
    vi.stubGlobal("fetch", async () => new Response(chart([30, 0], 0)));
    await run(() => getCachedSeries("market", "EXZR.BK", "1mo", "1d", true));
    const rows = ctx().marketDb.select().from(navHistory).all();
    expect(rows.map((r) => [r.ticker, r.date, r.nav])).toEqual([
      ["market:EXZR.BK", "2026-01-05", 30],
    ]);
    expect(ctx().marketDb.select().from(fundQuotes).get()?.nav).toBe(30);
  });
});

describe("the catalog", () => {
  it("adds a code only the price feed knows, and the directory's refresh keeps it", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (u: URL | string) => {
      asked.push(new URL(String(u)).pathname);
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  currency: "THB",
                  exchangeName: "SET",
                  longName: "Example Infrastructure Fund",
                },
                indicators: { quote: [{}] },
              },
            ],
          },
        }),
      );
    });
    await run(() => learnSetCodes(["EXIF", "EXTH", "DUAL"]));
    expect(asked).toHaveLength(1);
    const row = { code: "EXTH", name: "Example Thailand PCL", securityType: "stock" as const };
    const res = await run(() =>
      refreshSetSecurities({ fetchDirectory: async () => [row], fewest: 1, seenAt: "2026-02-01" }),
    );
    expect(res).toEqual({ upserted: 1, delisted: 5 });
    const { body } = await post([{ ticker: "EXIF", units: 1, amount: 10 }]);
    expect(body.inserted[0].ticker).toBe("EXIF.BK");
  });

  it("keeps the last directory when a fetch comes back short", async () => {
    await expect(
      run(() => refreshSetSecurities({ fetchDirectory: async () => [] })),
    ).rejects.toThrow(/keeping the last one/);
    expect((await post([{ ticker: "EXTH", units: 1, amount: 10 }])).status).toBe(201);
  });
});
