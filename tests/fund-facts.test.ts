// The facts an agent chooses a fund on: all-in cost, fee rank, same-index alternatives and
// the side-by-side comparison. The rule under test throughout is that what isn't known is
// said to be unknown and never ranks as cheap. Synthetic funds only.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { CheaperOutput, FundsOutput } from "@/lib/advisor/shape";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { type DbContext, getMarketDb, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import {
  type AllInCost,
  allInCost,
  type FeeRank,
  type FundFacts,
  feeRanks,
  getFundFacts,
} from "@/lib/db/queries/fund-facts";
import {
  type FundInsert,
  getCheaperAlternatives,
  resolveFundClass,
  similarCandidates,
  updateFundFacets,
  upsertFund,
  upsertFundFees,
} from "@/lib/db/queries/funds";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import {
  listShareClassesByProj,
  type ShareClassInsert,
  upsertShareClasses,
} from "@/lib/db/queries/share-classes";
import * as schema from "@/lib/db/schema";
import { registerCompareTool } from "@/lib/mcp/compare-tool";
import { computeFeeCreep } from "@/lib/portfolio/fee-creep";
import { makeTestDbContext } from "./db-helpers";

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const RECENT = daysAgo(30);
const OLD = daysAgo(400);

const S500_ETF = "Core S&P 500 ETF";

interface Cls extends Partial<ShareClassInsert> {
  ter?: number | null;
  /** The factsheet date of its fee. */
  feeFrom?: string;
}

/** A fund and its classes, each fee filed under the class it belongs to. */
function fund(
  projId: string,
  classes: Record<string, Cls>,
  over: Partial<FundInsert> & { benchmark?: string; indexFamily?: string | null } = {},
) {
  const { benchmark, indexFamily = null, regionFocus = "us", sectorFocus = null, ...row } = over;
  const codes = Object.keys(classes);
  const className = (code: string) => (codes.length === 1 ? "main" : code);
  upsertFund({
    projId,
    abbrName: codes.length === 1 ? codes[0] : `${projId}FUND`,
    englishName: `${projId} Fund`,
    assetClass: "equity",
    managementStyle: "PN",
    investRegion: "foreign",
    fxHedgingPolicy: "none",
    projRetailType: "R",
    status: "active",
    initDate: "2015-01-05",
    regisDate: "2015-03-02",
    ...row,
  });
  updateFundFacets([
    {
      projId,
      indexFamily,
      regionFocus,
      regionFocusSource: null,
      sectorFocus,
      aimcCategory: null,
    },
  ]);
  upsertShareClasses(
    codes.map((code) => {
      const { ter, feeFrom: _date, ...c } = classes[code];
      return { projId, className: className(code), ticker: code, currentTer: ter ?? null, ...c };
    }),
  );
  upsertFundFees(
    codes.flatMap((code) => {
      const { ter, feeFrom } = classes[code];
      return ter == null ? [] : [fee(projId, className(code), "total_expense", ter, feeFrom)];
    }),
  );
  if (benchmark)
    getMarketDb()
      .insert(schema.fundBenchmarks)
      .values({ projId, groupSeq: 1, benchmark, startDate: RECENT })
      .run();
}

function fee(
  projId: string,
  fundClassName: string,
  feeType: string,
  actualRatePct: number,
  periodStart = RECENT,
) {
  return {
    projId,
    fundClassName,
    feeType,
    feeTypeRaw: feeType,
    actualRatePct,
    rateCeilingPct: 3,
    periodStart,
    periodEnd: null,
  };
}

/** A feeder of a master fund, by default a US-registered S&P 500 ETF. */
const feeder = (
  projId: string,
  classes: Record<string, Cls>,
  master = S500_ETF,
  over: Parameters<typeof fund>[2] = {},
) =>
  fund(projId, classes, {
    isFeederFund: true,
    feederMasterFund: master,
    feederFundCountry: "สหรัฐอเมริกา",
    ...over,
  });

/** What a fund reports holding, as one line of its asset breakdown. */
const holds = (projId: string, assetName: string, assetRatio = 98) =>
  getMarketDb()
    .insert(schema.fundAssetAllocation)
    .values({ projId, assetName, assetRatio, startDate: RECENT, assetSeq: 1 })
    .run();

/** A direct index fund: it holds the shares itself, so its own fee is the whole cost. */
const direct = (
  code: string,
  ter: number | null,
  benchmark = "SET50 TRI",
  over: Record<string, unknown> & { feeFrom?: string; assets?: string | null } = {},
) => {
  const { feeFrom, assets = "หุ้นสามัญ", ...rest } = over;
  fund(
    code,
    { [code]: { ter, feeFrom } },
    {
      managementStyle: "PM",
      investRegion: "domestic",
      regionFocus: "thailand",
      benchmark,
      ...rest,
    },
  );
  if (assets) holds(code, assets);
};

function etf(symbol: string, name: string, ter: number | null) {
  getMarketDb()
    .insert(schema.usSecurities)
    .values({
      symbol,
      name,
      securityType: "etf",
      ter,
      terFiledOn: OLD,
      terCheckedAt: `${RECENT}T05:00:00Z`,
    })
    .run();
}

const inDb = <T>(fn: (ctx: DbContext) => T | Promise<T>): T | Promise<T> => {
  const ctx = makeTestDbContext();
  return runWithDbContext(ctx, () => fn(ctx));
};
const item = (ticker: string) => {
  const held = resolveFundClass({ ticker });
  if (!held) throw new Error(`no class ${ticker}`);
  return held.item;
};
const costOf = (ticker: string): AllInCost => allInCost(item(ticker));
const rankOf = (ticker: string): FeeRank =>
  feeRanks([item(ticker)], similarCandidates).get(ticker) as FeeRank;
const factsOf = (ticker: string): FundFacts => {
  const c = item(ticker);
  return getFundFacts([c], new Map([[c.projId, listShareClassesByProj(c.projId)]])).get(
    ticker,
  ) as FundFacts;
};

type Tool = {
  execute?: unknown;
  toModelOutput?: (a: { output: never }) => { value: unknown } | PromiseLike<{ value: unknown }>;
};
async function call<T>(tool: Tool, args: Record<string, unknown>) {
  const out = (await (tool.execute as (a: unknown, o: unknown) => unknown)(args, {})) as T;
  const shaped = await tool.toModelOutput?.({ output: out as never });
  return { out, text: String(shaped?.value) };
}
type Funds = FundsOutput & {
  funds: { abbr: string; allInCost: AllInCost; tracks: string | null }[];
};
const find = (args: Record<string, unknown>) =>
  call<Funds>(createAdvisorTools({ userId: null }).find_funds as Tool, args);
const cheaper = (args: Record<string, unknown>) =>
  call<CheaperOutput>(createAdvisorTools({ userId: null }).find_cheaper_alternatives as Tool, args);

interface CompareResult {
  notFound: string[];
  costOrder: {
    lowestFirst: { abbr: string; totalPct: number }[];
    notRanked: { abbr: string; reason: string }[];
  };
  differences: { what: string; same: boolean; values: Record<string, string> }[];
  returnsEndOn: string[];
  funds: ({ abbr: string; notes: string[]; feeRank: FeeRank } & FundFacts)[];
}
/** compare_funds as the MCP server runs it, inside the caller's context. */
async function compare(codes: string[]) {
  let handler: ((a: unknown) => Promise<{ isError?: boolean }>) | undefined;
  registerCompareTool(
    {
      registerTool: (_name: string, _spec: unknown, h: typeof handler) => {
        handler = h;
      },
    } as never,
    async (fn) => fn(),
    (output, _detail, summary) => ({
      content: [{ type: "text", text: summary }],
      structuredContent: output,
    }),
    (e) => ({ isError: true, content: [{ type: "text", text: (e as Error).message }] }),
  );
  const res = (await handler?.({ codes })) as {
    isError?: boolean;
    content: { text: string }[];
    structuredContent?: unknown;
  };
  return {
    isError: res.isError ?? false,
    text: res.content[0].text,
    out: res.structuredContent as CompareResult,
  };
}

describe("all-in cost", () => {
  it("adds the master fund's fee to the class's own, with both dates", () =>
    inDb(() => {
      etf("XMPL", S500_ETF, 0.0003);
      feeder("F1", { "F1-A": { ter: 0.6 }, "F1-E": { ter: 0.1 } }, `กองทุน ${S500_ETF}`);
      expect(costOf("F1-A")).toMatchObject({
        totalPct: 0.63,
        status: "complete",
        ownFeePct: 0.6,
        ownFeeAsOf: RECENT,
        masterFee: { symbol: "XMPL", feePct: 0.03, filedOn: OLD, checkedOn: RECENT },
        stale: false,
      });
      // Each class adds the one master fee to its own.
      expect(costOf("F1-E").totalPct).toBe(0.13);
    }));

  it("has no total when the master's fee isn't known, however low the own fee", () =>
    inDb(() => {
      etf("NOFEE", "Example Nofee S&P 500 ETF", null);
      etf("ZERO", "Example Zero S&P 500 ETF", 0);
      etf("XMPL", S500_ETF, 0.0003);
      feeder("A", { A: { ter: 0.1 } }, "Example Nofee S&P 500 ETF");
      feeder("B", { B: { ter: 0.1 } }, "Example Zero S&P 500 ETF");
      feeder("C", { C: { ter: 0.1 } }, "Example Luxembourg Growth Fund");
      // The same name registered in another country is another fund.
      feeder("D", { D: { ter: 0.1 } }, S500_ETF, { feederFundCountry: "ฮ่องกง" });
      for (const code of ["A", "B", "C", "D"])
        expect(costOf(code)).toMatchObject({
          totalPct: null,
          status: "master-fee-unknown",
          masterFee: null,
        });
    }));

  it("finds a renamed master by the name SEC's filings gave it, in the United States only", () =>
    inDb(() => {
      etf("PEJ", "Invesco Leisure and Entertainment ETF", 0.0057);
      const former = "Invesco Dynamic Leisure and Entertainment ETF";
      feeder("F", { F: { ter: 0.5 } }, former);
      feeder("G", { G: { ter: 0.5 } }, former, { feederFundCountry: "ไอร์แลนด์" });
      expect(costOf("F")).toMatchObject({ totalPct: 1.07, masterFee: { symbol: "PEJ" } });
      expect(costOf("G").status).toBe("master-fee-unknown");
    }));

  it("takes no fee from a name two ETFs share", () =>
    inDb(() => {
      etf("ONE", S500_ETF, 0.0003);
      etf("TWO", S500_ETF.toUpperCase(), 0.002);
      feeder("F", { F: { ter: 0.5 } });
      expect(costOf("F").status).toBe("master-fee-unknown");
    }));

  it("counts a fund that holds the shares itself as its own fee, and one of other funds as unknown", () =>
    inDb(() => {
      direct("STOCKS", 0.5);
      direct("SPECFF", 0.5);
      direct("UNITS", 0.5, "SET50 TRI", { assets: "หน่วยลงทุนต่างประเทศ" });
      // Nothing published about what it holds: it may hold funds.
      direct("NODATA", 0.5, "SET50 TRI", { assets: null });
      getMarketDb()
        .insert(schema.fundSpecifications)
        .values({ projId: "SPECFF", fundClassName: "main", specCode: "FF" })
        .run();
      expect(costOf("STOCKS")).toMatchObject({ totalPct: 0.5, status: "complete" });
      for (const code of ["SPECFF", "UNITS", "NODATA"])
        expect(costOf(code)).toMatchObject({ totalPct: null, status: "held-funds-fees-unknown" });
    }));

  it("doesn't lend a class another class's fee, or its date", () =>
    inDb(() => {
      etf("XMPL", S500_ETF, 0.0003);
      feeder("F", { "F-A": { ter: 0.6, feeFrom: OLD }, "F-E": { ter: 0.1 }, "F-R": {} });
      expect(costOf("F-R")).toMatchObject({ ownFeePct: null, status: "own-fee-unknown" });
      expect(costOf("F-A")).toMatchObject({ ownFeeAsOf: OLD, stale: true });
      expect(costOf("F-E")).toMatchObject({ ownFeeAsOf: RECENT, stale: false });
    }));

  it("leaves a fee undated when only a sibling on the same rate has a current filing", () =>
    inDb(() => {
      etf("XMPL", S500_ETF, 0.0003);
      feeder("F", { "F-A": { ter: 1.1 }, "F-D": { ter: 1.1 } });
      getMarketDb()
        .update(schema.fundFees)
        .set({ periodEnd: OLD })
        .where(eq(schema.fundFees.fundClassName, "F-A"))
        .run();
      expect(costOf("F-A")).toMatchObject({ ownFeePct: 1.1, ownFeeAsOf: null, stale: true });
      expect(costOf("F-D")).toMatchObject({ ownFeeAsOf: RECENT, stale: false });
    }));
});

describe("find_funds by all-in cost", () => {
  /** The lowest own fees belong to the funds whose total is unknown or out of date. */
  function seedMixed() {
    etf("CHEAP", S500_ETF, 0.0003);
    etf("DEAR", "Example Costly S&P 500 ETF", 0.009);
    feeder("KNOWN", { KNOWN: { ter: 0.6 } });
    feeder("DEARM", { DEARM: { ter: 0.2 } }, "Example Costly S&P 500 ETF");
    feeder("HIDDEN", { HIDDEN: { ter: 0.05 } }, "Example Elsewhere S&P 500 UCITS ETF");
    feeder("STALE", { STALE: { ter: 0.01, feeFrom: OLD } });
  }

  it("ranks known totals first, and says where the order stops meaning anything", () =>
    inDb(async () => {
      seedMixed();
      const { out, text } = await find({ indexOnly: true, sortBy: "all_in_cost" });
      expect(out.funds.map((f) => f.abbr)).toEqual(["KNOWN", "DEARM", "STALE", "HIDDEN"]);
      expect(out.cheapestAllInAbbr).toBe("KNOWN");
      expect(out.ordering).toContain("the first 2 sorted by all-in cost");
      expect(out.ordering).toContain("the last 2 not ranked");
      expect(text).toContain("KNOWN: 0.60% p.a., 0.63% all-in with the master's 0.03% (CHEAP)");
      expect(text).toContain("plus its master fund's fee, not known, so no all-in cost");
      expect(text).toContain(`out of date: fee as of ${OLD}`);
    }));

  it("keeps the default order by own fee, but warns and names the lowest known total", () =>
    inDb(async () => {
      seedMixed();
      const { out, text } = await find({ indexOnly: true });
      expect(out.funds.map((f) => f.abbr)).toEqual(["STALE", "HIDDEN", "DEARM", "KNOWN"]);
      expect(out.cheapestAllInAbbr).toBe("KNOWN");
      expect(text).toContain("don't call those cheap on their own fee alone");
    }));

  it("picks from every match, not only the first page by own fee", () =>
    inDb(async () => {
      seedMixed();
      const { out } = await find({ indexOnly: true, sortBy: "all_in_cost", limit: 1 });
      expect(out.funds.map((f) => f.abbr)).toEqual(["KNOWN"]);
    }));

  it("matches an index exactly, naming the variants it left out", () =>
    inDb(async () => {
      feeder("PLAIN", { PLAIN: { ter: 0.6 } }, S500_ETF, { indexFamily: "S&P 500" });
      feeder("EQUAL", { EQUAL: { ter: 0.1 } }, "SPDR S&P 500 Equal Weight ETF", {
        indexFamily: "S&P 500",
      });
      // The family is blank in the catalog, yet the master's name settles it.
      feeder("QFUND", { QFUND: { ter: 0.4 } }, "Invesco QQQ Trust, Series 1");
      const sp = await find({ trackingIndex: "s&p500" });
      expect(sp.out.funds.map((f) => f.abbr)).toEqual(["PLAIN"]);
      expect(sp.text).toContain("S&P 500 Equal Weight (1 fund)");
      const ndq = await find({ trackingIndex: "NASDAQ-100" });
      expect(ndq.out.funds.map((f) => [f.abbr, f.tracks])).toEqual([["QFUND", "NASDAQ-100"]]);
    }));
});

describe("fee rank among similar classes", () => {
  it("says the position, the group and how many are in it", () =>
    inDb(() => {
      for (const [i, code] of ["R1", "R2", "R3", "R4", "R5"].entries()) direct(code, 0.2 + i / 10);
      direct("NOFEE", null);
      direct("OTHER", 0.01, "SET100 TRI");
      direct("RMF1", 0.01, "SET50 TRI", { thaiName: "กองทุนตัวอย่างเพื่อการเลี้ยงชีพ" });
      expect(rankOf("R3")).toEqual({
        position: 3,
        of: 5,
        funds: 5,
        tied: 0,
        withoutFee: 1,
        medianPct: 0.4,
        group: "classes tracking the SET50 index, outside any tax wrapper",
      });
    }));

  it("shares a position on equal fees", () =>
    inDb(() => {
      for (const [code, ter] of Object.entries({ R1: 0.2, R2: 0.3, R3: 0.3, R4: 0.5, R5: 0.6 }))
        direct(code, ter);
      expect(rankOf("R2")).toMatchObject({ position: 2, tied: 1 });
      expect(rankOf("R4")).toMatchObject({ position: 4, tied: 0 });
    }));

  it("gives none when the group is too small, all one fund's, or unclear", () =>
    inDb(() => {
      for (const code of ["R1", "R2", "R3", "R4"]) direct(code, 0.3);
      expect(rankOf("R1")).toMatchObject({ position: null });
      fund(
        "ONE",
        Object.fromEntries(
          ["A", "B", "C", "D", "E", "F"].map((c, i) => [`ONE-${c}`, { ter: 0.1 + i / 10 }]),
        ),
        { managementStyle: "PM", benchmark: "SET100 TRI" },
      );
      expect(rankOf("ONE-A")).toMatchObject({ position: null });
      direct("BLEND", 0.3, "ดัชนีตัวอย่าง");
      expect(rankOf("BLEND")).toMatchObject({ position: null, group: null });
      fund("MIXED", { MIXED: { ter: 1 } }, { managementStyle: "AM", assetClass: null });
      expect(rankOf("MIXED")).toMatchObject({ position: null, group: null });
    }));

  it("keeps funds whose style isn't stated out of the active funds' group", () =>
    inDb(() => {
      for (const code of ["A1", "A2", "A3", "A4", "A5"])
        fund(code, { [code]: { ter: 1.5 } }, { managementStyle: "AM" });
      fund("OTHER", { OTHER: { ter: 0.1 } }, { managementStyle: "OT" });
      expect(rankOf("A1")).toMatchObject({ position: 1, of: 5 });
      expect(rankOf("OTHER")).toMatchObject({ position: null, group: null });
    }));

  it("leaves out old fees and classes the public can't buy, on both sides", () =>
    inDb(() => {
      for (const code of ["R1", "R2", "R3", "R4", "R5"]) direct(code, 0.5);
      fund(
        "MULTI",
        {
          "M-A": { ter: 0.6 },
          "M-I": { ter: 0.01, investorType: "institutional" },
          "M-OLD": { ter: 0.02, feeFrom: OLD },
        },
        { managementStyle: "PM", benchmark: "SET50 TRI", investRegion: "domestic" },
      );
      expect(rankOf("M-A")).toMatchObject({ position: 6, of: 6, withoutFee: 1 });
      expect(rankOf("M-I")).toMatchObject({ position: null });
      expect(rankOf("M-OLD")).toMatchObject({
        position: null,
        reason: "its published fee is over half a year old",
      });
    }));
});

describe("fair alternatives", () => {
  const basis = (code: string) =>
    getCheaperAlternatives(item(code)).map((c) => [c.ticker, c.basis, c.cheaperInTotal]);

  it("offers only the same index when the held fund's is known", () =>
    inDb(async () => {
      etf("XMPL", S500_ETF, 0.0003);
      feeder("HELD", { "HELD-A": { ter: 1 }, "HELD-E": { ter: 0.7 } });
      feeder("SAME", { SAME: { ter: 0.5 } });
      feeder("EQUAL", { EQUAL: { ter: 0.1 } }, "Example S&P 500 Equal Weight ETF");
      feeder("NDQ", { NDQ: { ter: 0.1 } }, "Invesco NASDAQ 100 ETF");
      expect(basis("HELD-A")).toEqual([
        ["SAME", "same-index", true],
        ["HELD-E", "same-fund", true],
      ]);
      const { text } = await cheaper({ fundAbbr: "HELD-A" });
      expect(text).toContain("SAME: 0.50% p.a., 0.53% all-in");
      expect(text).toContain("tracks the same index, S&P 500");
      // Nothing cheaper on that index is an answer; another index isn't a substitute.
      expect((await cheaper({ fundAbbr: "EQUAL" })).text).toContain(
        "tracks the S&P 500 Example Equal Weight index",
      );
    }));

  it("leaves out a cheap feeder whose master makes it cost more", () =>
    inDb(() => {
      etf("XMPL", S500_ETF, 0.0003);
      etf("DEAR", "Example Costly S&P 500 ETF", 0.009);
      feeder("HELD", { HELD: { ter: 0.8 } }, "SPDR S&P 500 ETF");
      etf("SPX", "SPDR S&P 500 ETF", 0.0009);
      feeder("TRAP", { TRAP: { ter: 0.3 } }, "Invesco S&P 500 ETF");
      etf("INV", "Invesco S&P 500 ETF", 0.009);
      feeder("GOOD", { GOOD: { ter: 0.5 } }, "Vanguard S&P 500 ETF");
      etf("VAN", "Vanguard S&P 500 ETF", 0.0003);
      expect(basis("HELD")).toEqual([["GOOD", "same-index", true]]);
    }));

  it("lists one with an unknown total after those known to cost less", () =>
    inDb(async () => {
      etf("SPX", "SPDR S&P 500 ETF", 0.0009);
      etf("VAN", "Vanguard S&P 500 ETF", 0.0003);
      feeder("HELD", { HELD: { ter: 0.8 } }, "SPDR S&P 500 ETF");
      feeder("MAYBE", { MAYBE: { ter: 0.1 } }, "HSBC S&P 500 UCITS ETF", {
        feederFundCountry: "ไอร์แลนด์",
      });
      feeder("SURE", { SURE: { ter: 0.5 } }, "Vanguard S&P 500 ETF");
      expect(basis("HELD")).toEqual([
        ["SURE", "same-index", true],
        ["MAYBE", "same-index", false],
      ]);
      const { text } = await cheaper({ fundAbbr: "HELD" });
      expect(text).toContain("the first 1 known to cost less in total, the rest only by own fee");
      expect(text).toContain("only its own fee is known to be lower");
    }));

  it("knows a total below the held fund's own fee is lower, whatever the held master charges", () =>
    inDb(() => {
      etf("XMPL", S500_ETF, 0.0003);
      feeder("HELD", { HELD: { ter: 0.6 } }, "HSBC S&P 500 UCITS ETF", {
        feederFundCountry: "ไอร์แลนด์",
      });
      feeder("LOW", { LOW: { ter: 0.3 } });
      feeder("NEAR", { NEAR: { ter: 0.58 } }, `iShares ${S500_ETF}`);
      etf("NEARM", `iShares ${S500_ETF}`, 0.0003);
      expect(basis("HELD")).toEqual([
        ["LOW", "same-index", true],
        ["NEAR", "same-index", false],
      ]);
    }));

  it("doesn't call an alternative surely cheaper on an out-of-date fee", () =>
    inDb(() => {
      direct("HELD", 0.6);
      direct("OLDFEE", 0.4, "SET50 TRI", { feeFrom: OLD });
      direct("NOW", 0.5);
      expect(basis("HELD")).toEqual([
        ["NOW", "same-index", true],
        ["OLDFEE", "same-index", false],
      ]);
    }));

  it("says when a match is only the same kind of fund, or the same master", () =>
    inDb(() => {
      const active = { managementStyle: "AN", regionFocus: "global" };
      feeder("HELD", { HELD: { ter: 1.8 } }, "Example Worldwide Growth Fund", active);
      feeder("TWIN", { TWIN: { ter: 1.5 } }, "กองทุน Example Worldwide Growth Fund", active);
      feeder("LIKE", { LIKE: { ter: 1.2 } }, "Another Global Fund", active);
      // One master charges both the same, so the lower own fee settles it.
      expect(basis("HELD")).toEqual([
        ["TWIN", "same-master", true],
        ["LIKE", "same-exposure", false],
      ]);
    }));

  it("carries the basis into the fee check", () =>
    inDb((ctx) => {
      direct("HELD", 0.9);
      direct("SAME", 0.4);
      direct("OTHER", 0.1, "SET100 TRI");
      runWithDbContext(ctx, () => {
        createBucket({
          id: "b",
          name: "Example",
          typeLabel: "Free",
          icon: "○",
          color: "#3b82f6",
          brokerage: "EXAMPLE",
        });
        createHoldingViaLedger({
          bucketId: "b",
          ticker: "HELD",
          englishName: "Example",
          thaiName: "",
          assetClass: "equity",
          region: "TH",
          units: 100,
          avgCost: 10,
          quoteSource: "thai_mutual_fund",
          source: "manual",
        });
      });
      expect(computeFeeCreep().map((f) => f.alternatives)).toMatchObject([
        [{ ticker: "SAME", basis: "same-index", cheaperInTotal: true }],
      ]);
    }));
});

describe("facts of one class", () => {
  const stats = (projId: string, fundClassName: string, over = {}) =>
    getMarketDb()
      .insert(schema.fundStatistics)
      .values({ projId, fundClassName, startDate: RECENT, ...over })
      .run();

  it("takes every figure from the class itself, with its date", () =>
    inDb(() => {
      fund(
        "F",
        { "F-H": { ter: 0.6 }, "F-UH": { ter: 0.6 } },
        { fxHedgingPolicy: "per-class", managementStyle: "AM" },
      );
      stats("F", "F-H", { fxHedgingRatio: 97.4, maximumDrawdown: -20.5, trackingError: 0.4 });
      stats("F", "F-UH", { fxHedgingRatio: 0, maximumDrawdown: 0, trackingError: 999.99 });
      upsertFundFees([
        fee("F", "F-H", "front_end", 1.5),
        fee("F", "F-H", "back_end", 0),
        // Sent before the class charged anything: superseded by the newer filing.
        fee("F", "F-H", "front_end", 9, OLD),
      ]);
      const h = factsOf("F-H");
      expect(h.hedging.ratioPct).toEqual({ value: 97.4, asOf: RECENT });
      expect(h.maxDrawdownPct).toEqual({ value: -20.5, asOf: RECENT });
      expect(h.tradingFees).toMatchObject({ buyPct: 1.5, sellPct: 0, buyMaxPct: 3, asOf: RECENT });
      const uh = factsOf("F-UH");
      expect(uh.hedging.ratioPct).toBeNull();
      expect(uh.maxDrawdownPct).toBeNull();
      expect(uh.trackingErrorPct).toBeNull();
      expect(uh.tradingFees).toBeNull();
    }));

  it("marks an old figure as old", () =>
    inDb(() => {
      direct("F", 0.5);
      stats("F", "main", { maximumDrawdown: -10, startDate: OLD });
      expect(factsOf("F").maxDrawdownPct).toEqual({ value: -10, asOf: OLD, stale: true });
    }));

  it("reads returns beside the benchmark's, dropping placeholders", () =>
    inDb(() => {
      direct("F", 0.5);
      const row = (type: string, period: string, value: string) => ({
        projId: "F",
        fundClassName: "main",
        startDate: RECENT,
        performanceTypeDesc: type,
        referencePeriod: period,
        performanceValue: value,
      });
      getMarketDb()
        .insert(schema.fundPerformance)
        .values([
          row("ผลตอบแทนกองทุนรวม", "1 year", "5.31"),
          row("ผลตอบแทนกองทุนรวม", "3 years", "0"),
          row("ผลตอบแทนตัวชี้วัด", "1 year", "6.53"),
          row("ความผันผวนของกองทุนรวม", "5 years", "17.3"),
        ])
        .run();
      expect(factsOf("F").returns).toEqual({
        asOf: RECENT,
        fund: { y1: 5.31, y3: null, y5: null },
        benchmark: { y1: 6.53, y3: null, y5: null },
      });
    }));

  it("tells no minimum purchase from one that isn't reported", () =>
    inDb(async () => {
      direct("NONE", 0.5);
      direct("PART", 0.5);
      getMarketDb()
        .insert(schema.fundSubscriptionMinimums)
        .values([
          { projId: "NONE", fundClassName: "main", minimumSubIpo: 0, minimumSub: 0 },
          { projId: "PART", fundClassName: "main", minimumSubIpo: 500, minimumSub: null },
        ])
        .run();
      expect(factsOf("NONE").minimums).toMatchObject({ first: 0, next: 0 });
      expect(factsOf("PART").minimums).toMatchObject({ first: 500, next: null });
      const { text } = await compare(["NONE", "PART"]);
      expect(text).toContain("No minimum purchase");
      expect(text).toContain("Minimum first purchase 500, then not reported");
    }));

  it("sizes the class, and the fund only when every class's size is known", () =>
    inDb(() => {
      fund("F", { "F-A": { ter: 1 }, "F-B": { ter: 1 } });
      const nav = (ticker: string, date: string, netAsset: number | null) =>
        getMarketDb()
          .insert(schema.navHistory)
          .values({ ticker: `thai_mutual_fund:${ticker}`, date, nav: 10, netAsset })
          .run();
      nav("F-A", daysAgo(3), 700);
      nav("F-A", daysAgo(2), null);
      expect(factsOf("F-A").classSizeThb).toEqual({ value: 700, asOf: daysAgo(3) });
      expect(factsOf("F-A").fundSizeThb).toBeNull();
      nav("F-B", daysAgo(5), 300);
      expect(factsOf("F-A").fundSizeThb).toEqual({ value: 1000, asOf: daysAgo(5) });
    }));

  it("dates a fund from its registration, as its factsheet does", () =>
    inDb(() => {
      direct("F", 0.5);
      expect(factsOf("F").startedOn).toBe("2015-03-02");
    }));
});

describe("compare_funds", () => {
  it("lines the funds up, ranks only what is known and says what differs", () =>
    inDb(async () => {
      etf("XMPL", S500_ETF, 0.0003);
      feeder("F1", { F1: { ter: 0.6 } }, S500_ETF, { fxHedgingPolicy: "full" });
      feeder("F2", { F2: { ter: 0.2 } }, "HSBC S&P 500 UCITS ETF", {
        feederFundCountry: "ไอร์แลนด์",
      });
      const { out, text } = await compare(["f1", "F2", "F1", "NOPE"]);
      expect(out.funds.map((f) => f.abbr)).toEqual(["F1", "F2"]);
      expect(out.notFound).toEqual(["NOPE"]);
      expect(out.costOrder).toEqual({
        lowestFirst: [{ abbr: "F1", totalPct: 0.63 }],
        notRanked: [{ abbr: "F2", reason: "its master fund's fee isn't known" }],
      });
      const row = (what: string) => out.differences.find((d) => d.what === what);
      expect(row("index tracked")).toEqual({
        what: "index tracked",
        same: true,
        values: { F1: "S&P 500", F2: "S&P 500" },
      });
      expect(row("currency hedging")).toMatchObject({ same: false });
      expect(text).toContain("Not ranked on cost: F2 (its master fund's fee isn't known)");
      expect(text).toContain("about 500 large US companies");
    }));

  it("never calls two unknowns alike", () =>
    inDb(async () => {
      direct("A", 0.5, "ดัชนีตัวอย่าง");
      direct("B", 0.5, "ดัชนีอื่น");
      const { out } = await compare(["A", "B"]);
      expect(out.differences.find((d) => d.what === "index tracked")).toEqual({
        what: "index tracked",
        same: false,
        values: { A: "not known", B: "not known" },
      });
    }));

  it("doesn't call a fund active when its style isn't stated", () =>
    inDb(async () => {
      feeder("OTHER", { OTHER: { ter: 0.7 } }, S500_ETF, { managementStyle: "OT" });
      direct("ACTIVE", 0.5, "SET TRI", { managementStyle: "AM" });
      const { out, text } = await compare(["OTHER", "ACTIVE"]);
      expect(out.differences.find((d) => d.what === "index tracked")?.values).toEqual({
        OTHER: "not known",
        ACTIVE: "none (actively managed)",
      });
      expect(text).toContain("Holds: style not stated");
    }));

  it("gives a reused code the live fund's facts, and says so", () =>
    inDb(async () => {
      direct("CODE", 3, "SET100 TRI", {
        status: "inactive",
        cancelDate: "2020-05-01",
        regisDate: "2010-01-04",
      });
      // Same code, another fund: the class table hands the code over.
      fund(
        "NEW",
        { CODE: { ter: 0.4 } },
        { managementStyle: "PM", benchmark: "SET50 TRI", regisDate: "2021-02-01" },
      );
      const { out, text } = await compare(["CODE"]);
      expect(out.funds[0]).toMatchObject({
        abbr: "CODE",
        closed: null,
        startedOn: "2021-02-01",
        tracks: { name: "SET50" },
        cost: { ownFeePct: 0.4 },
      });
      expect(text).toContain("More than one fund has used the code CODE");
    }));

  it("says a closed fund is closed and keeps it out of every order", () =>
    inDb(async () => {
      direct("GONE", 0.1, "SET50 TRI", { status: "inactive", cancelDate: "2026-02-03" });
      direct("LIVE", 0.5);
      const { out, text } = await compare(["GONE", "LIVE"]);
      expect(out.costOrder.lowestFirst.map((o) => o.abbr)).toEqual(["LIVE"]);
      expect(out.funds[0].feeRank).toMatchObject({ position: null, reason: "the fund is closed" });
      expect(text).toContain("This fund is closed (2026-02-03)");
    }));

  it("says which class stands in for a fund's own code", () =>
    inDb(async () => {
      fund("MULTI", { "MULTI-A": { ter: 1 }, "MULTI-E": { ter: 0.2 } });
      const { out } = await compare(["MULTIFUND"]);
      expect(out.funds[0].notes[0]).toContain("MULTIFUND has several share classes");
    }));

  it("errors, naming the code, when nothing matches", () =>
    inDb(async () => {
      const res = await compare(["NOPE"]);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("NOPE");
    }));
});
