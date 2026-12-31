// The advisor + MCP fund tools, the fee check and the look-through all work on the
// share classes people hold and buy, never on the SEC's parent fund (ADR 0002):
// every returned code is a priceable class with that class's own fee, tax wrapper
// and distribution policy. Synthetic funds only.
import { describe, expect, it } from "vitest";
import { portfolioModelText } from "@/lib/advisor/shape";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { type DbContext, getAppDb, getMarketDb, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { upsertFundAssetAllocation } from "@/lib/db/queries/fund-enrichment";
import {
  type FundInsert,
  findShareClasses,
  resolveFundClass,
  updateFundFacets,
  upsertFund,
  upsertFundFees,
} from "@/lib/db/queries/funds";
import { listHoldings } from "@/lib/db/queries/holdings";
import { estimateMix } from "@/lib/db/queries/models";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { type ShareClassInsert, upsertShareClasses } from "@/lib/db/queries/share-classes";
import * as schema from "@/lib/db/schema";
import { computeFeeCreep } from "@/lib/portfolio/fee-creep";
import { computeLookThrough } from "@/lib/portfolio/look-through";
import type { Holding } from "@/lib/static/types";
import { makeTestDbContext } from "./db-helpers";

/** A factsheet date recent enough that its figures count as current. */
const LAST_MONTH = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

type Cls = Partial<ShareClassInsert> & { ter?: number | null };

/** One fund with its share classes; `parentTer` is the fund-level fee cache. */
function seed(
  projId: string,
  classes: Record<string, Cls>,
  over: Partial<FundInsert> & { parentTer?: number } = {},
) {
  const { parentTer, ...fund } = over;
  upsertFund({
    projId,
    abbrName: `${projId}FUND`,
    englishName: `${projId} US Index`,
    assetClass: "equity",
    managementStyle: "PM",
    investRegion: "foreign",
    projRetailType: "R",
    status: "active",
    ...fund,
  });
  updateFundFacets([
    {
      projId,
      indexFamily: "S&P 500",
      regionFocus: "us",
      regionFocusSource: null,
      sectorFocus: null,
      aimcCategory: null,
    },
  ]);
  // It holds shares itself, so its own fee is the whole cost.
  upsertFundAssetAllocation(projId, [
    { projId, startDate: LAST_MONTH, assetSeq: 1, assetName: "หุ้นสามัญ", assetRatio: 98 },
  ]);
  if (parentTer != null) {
    upsertFundFees([
      {
        projId,
        fundClassName: "fee-row",
        feeType: "total_expense",
        feeTypeRaw: "Total Fee and Expense",
        actualRatePct: parentTer,
        rateCeilingPct: parentTer + 1,
        periodStart: LAST_MONTH,
        periodEnd: null,
      },
    ]);
  }
  upsertShareClasses(
    Object.entries(classes).map(([code, { ter, ...c }]) => ({
      projId,
      className: code,
      ticker: code,
      currentTer: ter ?? null,
      ...c,
    })),
  );
  // Each class's own filing. Written past upsertFundFees, which would recompute the
  // fund-level fee that `parentTer` sets.
  const filed = Object.entries(classes).filter(([, c]) => c.ter);
  if (filed.length > 0)
    getMarketDb()
      .insert(schema.fundFees)
      .values(
        filed.map(([code, c]) => ({
          projId,
          fundClassName: code,
          feeType: "total_expense",
          feeTypeRaw: "Total Fee and Expense",
          actualRatePct: c.ter,
          periodStart: LAST_MONTH,
        })),
      )
      .run();
}

/** A multi-class index fund shaped like a real one: channels, wrappers, audiences. */
function seedFamily() {
  seed(
    "EX500",
    {
      "EX500-A": { ter: 1.11, distributionPolicy: "accumulating", classDetailTh: "ชนิดสะสมมูลค่า" },
      "EX500-D": { ter: 1.1, distributionPolicy: "dividend", classDetailTh: "ชนิดจ่ายเงินปันผล" },
      "EX500-E": {
        ter: 0.11,
        distributionPolicy: "accumulating",
        classDetailTh: "ชนิดช่องทางอิเล็กทรอนิกส์",
      },
      "EX500-R": { classDetailTh: "ชนิดรับซื้อคืนอัตโนมัติ" }, // no published fee
      "EX500-P": { ter: 0.05, investorType: "restricted", classDetailTh: "ชนิดผู้ลงทุนกลุ่ม/บุคคล" },
      "EX500-I": { ter: 0.04, investorType: "institutional", classDetailTh: "ชนิดผู้ลงทุนสถาบัน" },
      "EX500-IN": { ter: 0.03, investorType: "insurance", classDetailTh: "ชนิดควบประกัน" },
      // Stored before the classifier knew the label: the audience is in the detail.
      "EX500-PVD": { ter: 0.02, classDetailTh: "ชนิดรองรับกองทุนสำรองเลี้ยงชีพ" },
      "EX500-SSF": { ter: 1.0, taxIncentiveType: "SSF", classDetailTh: "ชนิดเพื่อการออม" },
      "EX500-SSFE": {
        ter: 0.11,
        taxIncentiveType: "SSF",
        classDetailTh: "ชนิดเพื่อการออมผ่านช่องทางอิเล็กทรอนิกส์",
      },
    },
    { parentTer: 1.11 },
  );
}

/** A single-class fund: one "main" class priced under the parent's own code. */
function seedSingle(code: string, ter: number | undefined, over: Partial<FundInsert> = {}) {
  seed(
    code,
    { main: { ticker: code, ter, investorType: "retail" } },
    { abbrName: code, parentTer: ter, ...over },
  );
}

/** Mixed funds (the SEC data gives them no asset class) beside cheaper ones that have one. */
function seedUnclassified() {
  seed("MIX", { "MIX-A": { ter: 1.5 }, "MIX-E": { ter: 0.9 } }, { assetClass: null });
  seedSingle("MIX2", 0.8, { assetClass: null });
  seedSingle("MONEY", 0.1, { assetClass: "cash" });
  seedSingle("EQUITY", 1.0);
}

function inDb<T>(fn: (ctx: DbContext) => T | Promise<T>): T | Promise<T> {
  const ctx = makeTestDbContext();
  return runWithDbContext(ctx, () => fn(ctx));
}

interface Row {
  abbr: string;
  fundAbbr: string | null;
  terPct: number | null;
  terLabel: string;
  taxIncentiveType: string | null;
  distributionPolicy: string | null;
  availability: string | null;
  sameFund?: boolean;
  otherClasses?: Row[];
}
interface FundsResult {
  count: number;
  funds: Row[];
  cheapestAbbr: string | null;
  message: string;
}
interface CheaperResult {
  ok: boolean;
  count: number;
  alternatives: Row[];
  referenceAbbr?: string;
  referenceTerPct?: number | null;
  message: string;
}

type Tool = {
  execute?: unknown;
  toModelOutput?: unknown;
};
async function call<T>(tool: Tool, args: object): Promise<{ out: T; text: string }> {
  const out = await (tool.execute as (a: object, o: object) => Promise<T>)(args, {});
  const shaped = (tool.toModelOutput as (a: { output: T }) => { value: string })({ output: out });
  return { out, text: shaped.value };
}
const findFundsTool = (args: object) =>
  call<FundsResult>(createAdvisorTools({ userId: null }).find_funds, args);
const cheaperTool = (args: object) =>
  call<CheaperResult>(createAdvisorTools({ userId: null }).find_cheaper_alternatives, args);

const allCodes = (r: FundsResult) =>
  r.funds.flatMap((f) => [f.abbr, ...(f.otherClasses ?? []).map((c) => c.abbr)]);

describe("find_funds returns holdable share classes", () => {
  it("ranks a fund by its cheapest public class, with that class's own code and fee", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      const { out } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.funds.map((f) => [f.abbr, f.terPct])).toEqual([
        ["EX500-E", 0.11],
        ["MID", 0.39],
      ]);
      expect(out.cheapestAbbr).toBe("EX500-E");
      expect(allCodes(out)).not.toContain("EX500FUND");
      expect(out.funds[0].fundAbbr).toBe("EX500FUND");
    }));

  it("folds the fund's other classes under it, so one fund can't fill the list", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      const { out, text } = await findFundsTool({ trackingIndex: "S&P 500", limit: 2 });
      expect(out.count).toBe(2);
      const others = out.funds[0].otherClasses ?? [];
      expect(others.map((c) => c.abbr)).toEqual([
        "EX500-SSFE",
        "EX500-SSF",
        "EX500-D",
        "EX500-A",
        "EX500-R",
      ]);
      expect(others.find((c) => c.abbr === "EX500-D")?.distributionPolicy).toBe("dividend");
      expect(others.find((c) => c.abbr === "EX500-SSF")?.taxIncentiveType).toBe("SSF");
      expect(text).toContain("EX500-E: 0.11% p.a.");
      expect(text).toContain("ชนิดช่องทางอิเล็กทรอนิกส์");
      expect(text).toMatch(/fund company/i);
    }));

  it("says a class's fee is unpublished instead of borrowing the parent's", () =>
    inDb(async () => {
      seed("NOFEE", { "NOFEE-A": { ter: null }, "NOFEE-B": { ter: 0 } }, { parentTer: 0.2 });
      seedSingle("MID", 0.39);
      const { out } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.funds[0].abbr).toBe("MID"); // unpublished sorts last, not at 0 or 0.2
      const nofee = out.funds[1];
      expect(nofee.terPct).toBeNull();
      expect(nofee.terLabel).toBe("TER not published");
      expect(nofee.otherClasses?.[0].terPct).toBeNull();
      expect(out.cheapestAbbr).toBe("MID");
    }));

  it("names no cheapest fund when no fee is published", () =>
    inDb(async () => {
      seed("NOFEE", { "NOFEE-A": {}, "NOFEE-B": {} }, { parentTer: 0.2 });
      const { out, text } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.cheapestAbbr).toBeNull();
      expect(text).not.toContain("lowest TER");
    }));

  it("leaves out classes and funds the public can't buy when browsing", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("ACCRED", 0.01, { projRetailType: "A" });
      seedSingle("PROVID", 0.01, { projRetailType: "V" });
      const codes = allCodes((await findFundsTool({ trackingIndex: "S&P 500" })).out);
      for (const hidden of ["EX500-P", "EX500-I", "EX500-IN", "EX500-PVD", "ACCRED", "PROVID"])
        expect(codes).not.toContain(hidden);
    }));

  it("doesn't let a class closed to the public earn its fund a place", () =>
    inDb(async () => {
      seed("DEAR", {
        "DEAR-A": { ter: 1.9 },
        "DEAR-P": { ter: 0.01, investorType: "restricted" },
      });
      seedSingle("MID", 0.39);
      const { out } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.funds.map((f) => f.abbr)).toEqual(["MID", "DEAR-A"]);
    }));

  it("finds and labels a restricted class when the search names it, never as the cheapest pick", () =>
    inDb(async () => {
      seedFamily();
      const { out, text } = await findFundsTool({ query: "EX500-P" });
      expect(out.funds[0].abbr).toBe("EX500-P");
      expect(out.funds[0].availability).toMatch(/not open to the general public/i);
      expect(text).toMatch(/not open to the general public/i);
      expect(allCodes(out)).not.toContain("EX500-I");
      expect(out.cheapestAbbr).toBe("EX500-E");
    }));

  it("leads with the class the search names and labels a restricted fund", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("ACCRED", 0.01, { projRetailType: "A" });
      expect((await findFundsTool({ query: "ex500-d" })).out.funds[0].abbr).toBe("EX500-D");
      const accred = (await findFundsTool({ query: "ACCRED" })).out.funds[0];
      expect(accred.abbr).toBe("ACCRED");
      expect(accred.availability).toMatch(/accredited/i);
    }));

  it("filters a tax wrapper per class, reading it from the fund's name where the SEC label is blank", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("EXRMF", 0.63, { thaiName: "กองทุนเปิดตัวอย่าง หุ้นยูเอส เพื่อการเลี้ยงชีพ" });
      const ssf = (await findFundsTool({ trackingIndex: "S&P 500", taxIncentive: "SSF" })).out;
      expect(allCodes(ssf)).toEqual(["EX500-SSFE", "EX500-SSF"]);
      const rmf = (await findFundsTool({ trackingIndex: "S&P 500", taxIncentive: "RMF" })).out;
      expect(rmf.funds.map((f) => [f.abbr, f.taxIncentiveType])).toEqual([["EXRMF", "RMF"]]);
    }));

  it("keeps a single-class fund as it was: the fund's code and published fee", () =>
    inDb(async () => {
      seed(
        "SOLO",
        { main: { ticker: "SOLO", ter: 0, investorType: "retail" } },
        { abbrName: "SOLO", parentTer: 0.5 },
      );
      const { out, text } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.funds).toHaveLength(1);
      expect(out.funds[0]).toMatchObject({ abbr: "SOLO", terPct: 0.5, otherClasses: [] });
      expect(text).toContain(
        "- SOLO: 0.50% p.a. (tracks S&P 500, foreign, currency: hedging unknown)",
      );
    }));

  it("lists a fund whose classes aren't enumerated yet under its own code, unless another fund holds it", () =>
    inDb(async () => {
      seed("NEWF", {}, { abbrName: "NEWF", parentTer: 0.3 });
      seed("TWIN", {}, { abbrName: "TAKEN", parentTer: 0.1 });
      seedSingle("TAKEN", 0.7);
      const { out } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.funds.map((f) => [f.abbr, f.terPct])).toEqual([
        ["NEWF", 0.3],
        ["TAKEN", 0.7],
      ]);
    }));
});

describe("funds that are easy to lose", () => {
  /** A fund re-registered under its old code: the closed one still holds the class row. */
  const seedReregistered = () => {
    seed(
      "OLDREG",
      { main: { ticker: "REREG", ter: null } },
      { abbrName: "REREG", status: "inactive" },
    );
    seed("NEWREG", {}, { abbrName: "REREG", parentTer: 0.82 });
  };

  it("finds an active fund whose code a closed fund still claims", () =>
    inDb(async () => {
      seedReregistered();
      seedSingle("MID", 0.39);
      const { out } = await findFundsTool({ trackingIndex: "S&P 500" });
      expect(out.funds.map((f) => [f.abbr, f.terPct])).toEqual([
        ["MID", 0.39],
        ["REREG", 0.82],
      ]);
      for (const args of [{ fundAbbr: "rereg" }, { projId: "NEWREG" }]) {
        const alt = (await cheaperTool(args)).out;
        expect(alt.referenceTerPct).toBe(0.82);
        expect(alt.alternatives.map((a) => a.abbr)).toEqual(["MID"]);
      }
    }));

  it("keeps a holding on the closed fund it is anchored to", () =>
    inDb(() => {
      seedReregistered();
      const held = { ticker: "REREG", catalogProjId: "OLDREG", catalogClassName: "main" };
      expect(resolveFundClass(held)?.item.projId).toBe("OLDREG");
    }));

  it("applies a tax wrapper to every fund a text search matches, not only the top ones", () =>
    inDb(async () => {
      for (let i = 0; i < 205; i++) seedSingle(`PLAIN${i}`, 0.5, { englishName: "Widget" });
      seedSingle("WRAPPED", 0.6, {
        englishName: "Widget with a much longer name that ranks lower",
        thaiName: "กองทุนเปิดตัวอย่าง เพื่อการเลี้ยงชีพ",
      });
      const { out } = await findFundsTool({ query: "widget", taxIncentive: "RMF" });
      expect(out.funds.map((f) => f.abbr)).toEqual(["WRAPPED"]);
    }));
});

describe("find_cheaper_alternatives compares the held class", () => {
  it("compares a fund with no asset class only with others that have none", () =>
    inDb(async () => {
      seedUnclassified();
      const codes = async (fundAbbr: string) =>
        (await cheaperTool({ fundAbbr })).out.alternatives.map((a) => a.abbr);
      expect(await codes("MIX-A")).toEqual(["MIX2", "MIX-E"]);
      expect(await codes("EQUITY")).toEqual([]);
    }));

  it("gives a single slot to the cheapest fund, not the held fund's own class", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("LOW", 0.05);
      const { out } = await cheaperTool({ fundAbbr: "EX500-A", limit: 1 });
      expect(out.alternatives.map((a) => a.abbr)).toEqual(["LOW"]);
    }));

  it("accepts a class code and names the fund's own cheaper class", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      const { out, text } = await cheaperTool({ fundAbbr: "ex500-a" });
      expect(out.referenceAbbr).toBe("EX500-A");
      expect(out.referenceTerPct).toBe(1.11);
      expect(out.alternatives.map((a) => [a.abbr, a.sameFund])).toEqual([
        ["EX500-E", true],
        ["MID", false],
      ]);
      expect(text).toContain("EX500-A (1.11% p.a.)");
      expect(text).toMatch(/same fund/i);
      expect(text).toMatch(/fund company/i);
    }));

  it("uses the held class's own fee, not the parent's", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      const { out } = await cheaperTool({ fundAbbr: "EX500-E" });
      expect(out.count).toBe(0);
      expect(out.message).toMatch(/no cheaper/i);
    }));

  it("says so when the held class has no published fee", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      const { out } = await cheaperTool({ fundAbbr: "EX500-R" });
      expect(out.count).toBe(0);
      expect(out.message).toMatch(/fee.*not published/i);
    }));

  it("stays within the same tax wrapper in both directions", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      seedSingle("RMF1", 0.9, { thaiName: "กองทุนเปิดหนึ่ง เพื่อการเลี้ยงชีพ" });
      seedSingle("RMF2", 0.6, { thaiName: "กองทุนเปิดสอง เพื่อการเลี้ยงชีพ" });
      const codes = async (fundAbbr: string) =>
        (await cheaperTool({ fundAbbr })).out.alternatives.map((a) => a.abbr);
      expect(await codes("EX500-SSF")).toEqual(["EX500-SSFE"]);
      expect(await codes("RMF1")).toEqual(["RMF2"]);
      expect(await codes("EX500-A")).toEqual(["EX500-E", "MID"]);
    }));

  it("keeps the same fund's cheaper class when cheaper funds fill the limit", () =>
    inDb(async () => {
      seed("HELD", { "HELD-A": { ter: 1.2 }, "HELD-B": { ter: 0.9 } });
      for (const [i, code] of ["C1", "C2", "C3"].entries()) seedSingle(code, 0.1 + i / 10);
      const { out } = await cheaperTool({ fundAbbr: "HELD-A", limit: 2 });
      expect(out.alternatives.map((a) => a.abbr)).toEqual(["C1", "HELD-B"]);
    }));

  it("still takes a parent code or a project id, and says which class it compared", () =>
    inDb(async () => {
      seedFamily();
      seedSingle("MID", 0.39);
      for (const args of [{ fundAbbr: "EX500FUND" }, { projId: "EX500" }]) {
        const { out, text } = await cheaperTool(args);
        expect(out.referenceAbbr).toBe("EX500-A");
        expect(out.alternatives.map((a) => a.abbr)).toEqual(["EX500-E", "MID"]);
        expect(text).toMatch(/several share classes.*EX500-A/i);
      }
      const single = await cheaperTool({ projId: "MID" });
      expect(single.out.referenceAbbr).toBe("MID");
      expect(single.text).not.toMatch(/several share classes/i);
    }));
});

describe("a held class code reaches its fund", () => {
  const hold = (ctx: DbContext, ...tickers: string[]) => {
    ctx.appDb
      .insert(schema.buckets)
      .values({ id: "b1", name: "T", brokerage: "—", createdAt: "x", updatedAt: "x" })
      .run();
    for (const ticker of tickers)
      createHoldingViaLedger({
        bucketId: "b1",
        ticker,
        englishName: ticker,
        units: 1,
        quoteSource: "thai_mutual_fund",
      });
  };

  it("resolves class codes, parent codes and project ids through one resolver", () =>
    inDb(() => {
      seedFamily();
      expect(resolveFundClass({ ticker: "ex500-e" })?.item.ticker).toBe("EX500-E");
      expect(resolveFundClass({ ticker: "ex500-e" })?.assumed).toBe(false);
      expect(resolveFundClass({ ticker: "EX500FUND" })?.assumed).toBe(true);
      expect(resolveFundClass({ projId: "EX500" })?.item.projId).toBe("EX500");
      expect(resolveFundClass({ ticker: "NOPE" })).toBeNull();
      expect(resolveFundClass({ projId: "NOPE" })).toBeNull();
    }));

  it("the fee check finds a holding stored as a class code", () =>
    inDb((ctx) => {
      seedFamily();
      seedSingle("MID", 0.39);
      hold(ctx, "EX500-A", "EX500-SSF", "EX500-R");
      const found = computeFeeCreep();
      expect(
        found.map((f) => [f.heldTicker, f.heldTer, f.alternatives.map((a) => a.ticker)]),
      ).toEqual([
        ["EX500-A", 1.11, ["EX500-E", "MID"]],
        ["EX500-SSF", 1.0, ["EX500-SSFE"]],
      ]);
    }));

  it("the fee check compares a fund with no asset class only with its like", () =>
    inDb((ctx) => {
      seedUnclassified();
      hold(ctx, "MIX-A");
      expect(computeFeeCreep()[0].alternatives.map((a) => a.ticker)).toEqual(["MIX2", "MIX-E"]);
    }));

  it("the fee check ignores a cash account named like a fund", () =>
    inDb((ctx) => {
      seedSingle("SAVINGS", 1.5);
      seedSingle("MID", 0.39);
      hold(ctx);
      createHoldingViaLedger({
        bucketId: "b1",
        ticker: "SAVINGS",
        englishName: "Savings",
        units: 100,
        quoteSource: "cash",
      });
      expect(computeFeeCreep()).toEqual([]);
    }));

  it("the look-through reads the parent fund's holdings for a class code", () =>
    inDb((ctx) => {
      seedFamily();
      ctx.marketDb
        .insert(schema.fundTopHoldings)
        .values({
          projId: "EX500",
          startDate: "2026-01-01",
          assetSeq: 1,
          assetName: "Example Corp",
          assetRatio: 40,
        })
        .run();
      const held = (h: Partial<Holding>) =>
        ({ value: 100, class: "equity", quoteSource: "thai_mutual_fund", ...h }) as Holding;
      const lt = computeLookThrough([held({ ticker: "EX500-E" })]);
      expect(lt?.maxName?.label).toBe("Example Corp");
      // One fund in two portfolios counts once, keyed or not, whatever the code's case.
      const twice = computeLookThrough([
        held({ ticker: "Ex500-E", positionKey: "EX500-E" }),
        held({ ticker: "Ex500-e" }),
      ]);
      expect(twice?.maxName?.fundCount).toBe(1);
      // An anchored holding keeps to its own fund, whatever now owns its code.
      expect(computeLookThrough([held({ ticker: "EX500-E", catalogProjId: "GONE" })])).toBeNull();
      expect(computeLookThrough([held({ ticker: "EX500-E", quoteSource: "cash" })])).toBeNull();
    }));
});

describe("Explore keeps its own list", () => {
  it("lists every class, one with no published fee last and never with the fund's", () =>
    inDb(() => {
      seedFamily();
      const items = findShareClasses({ trackingIndex: "S&P 500" }).items;
      expect(items.find((c) => c.ticker === "EX500-R")?.ter).toBeNull();
      const fees = items.map((c) => c.ter);
      expect(fees.slice(fees.indexOf(null)).every((f) => f === null)).toBe(true);
      expect(items.map((c) => c.ticker)).toContain("EX500-P");
    }));
});

describe("a held class with no published fee", () => {
  const hold = (ticker: string) =>
    createHoldingViaLedger({
      bucketId: "b1",
      ticker,
      englishName: ticker,
      quoteSource: "thai_mutual_fund",
      units: 10,
      avgCost: 10,
      ter: 1.5, // copied from the fund when the holding was made
    });
  const setup = () => {
    createBucket({ id: "b1", name: "Core", brokerage: "Example" });
    seed("MANY", { "EX-A": { ter: 0.9 }, "EX-B": { ter: null } }, { parentTer: 1.5 });
    seed("ONE", { "EX-ONE": { ter: null } }, { parentTer: 0.7 });
    // Registered since the classes were last refreshed.
    seed("NEW", {}, { parentTer: 0.6, abbrName: "EX-NEW" });
    for (const t of ["EX-A", "EX-B", "EX-ONE", "EX-NEW"]) hold(t);
  };
  const EXPECTED = { "EX-A": 0.9, "EX-B": null, "EX-ONE": 0.7, "EX-NEW": 0.6 };
  const fees = () => Object.fromEntries(listHoldings("b1").map((h) => [h.ticker, h.ter]));

  it("reads as unknown, whether the holding is bound to its fund or goes by its code", () =>
    inDb(() => {
      setup();
      expect(fees()).toEqual(EXPECTED);
      getAppDb()
        .update(schema.holdings)
        .set({ catalogProjId: null, catalogClassName: null, catalogIsin: null })
        .run();
      expect(fees()).toEqual(EXPECTED);
    }));

  it("takes the fund's fee when held under a code no class has", () =>
    inDb(() => {
      setup();
      hold("MANYFUND"); // the fund's own code, not one of its classes'
      expect(fees()).toMatchObject({ MANYFUND: 1.5, "EX-B": null });
    }));

  it("is left out of a template's fee", () =>
    inDb(() => {
      setup();
      const mix = (...tickers: string[]) =>
        estimateMix(tickers.map((ticker) => ({ label: ticker, ticker, pct: 50, color: "#000" })));
      expect(mix("EX-A", "EX-B")).toMatchObject({ ter: 0.9, terCoverage: 50 });
      expect(mix("EX-B", "EX-B").ter).toBeNull();
    }));

  it("reaches the Advisor as not published, never as 0", () =>
    inDb(async () => {
      createBucket({ id: "b1", name: "Core", brokerage: "Example" });
      seed("MANY", { "EX-A": { ter: 0.9 }, "EX-B": { ter: null } }, { parentTer: 1.5 });
      hold("EX-B");
      const read = () =>
        createAdvisorTools({ userId: null }).read_portfolio.execute?.(
          {},
          {} as never,
        ) as unknown as Promise<Parameters<typeof portfolioModelText>[0]>;
      expect(portfolioModelText(await read())).toContain("Blended fee not published.");
      hold("EX-A");
      expect(portfolioModelText(await read())).toContain(
        "Blended fee 0.9% on the 50% of fund money with a published fee (1 holding: fee not published).",
      );
    }));
});
