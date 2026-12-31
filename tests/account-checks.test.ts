// Checking a portfolio against its broker's or bank's figures: what compares equal,
// what is explained and how, and when a saved match stops holding. Synthetic codes,
// names and figures only.
import { beforeEach, describe, expect, it } from "vitest";
import type { PortfolioOutput } from "@/lib/advisor/shape";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import {
  accountCheckStatuses,
  type CashFigure,
  CheckInputError,
  compareAccount,
  deleteAccountCheck,
  type HoldingFigure,
  saveAccountCheck,
} from "@/lib/db/queries/account-checks";
import { createBucket, deleteBucket, getBucket } from "@/lib/db/queries/buckets";
import { setAccountEarmark } from "@/lib/db/queries/earmarks";
import { listHoldings } from "@/lib/db/queries/holdings";
import { editHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import {
  deleteTransaction,
  deleteTransactionsByIds,
  getOwnedTransactions,
  insertTransactions,
  restoreTransactions,
  type TransactionInsert,
  updateTransaction,
} from "@/lib/db/queries/transactions";
import {
  accountChecks,
  fundCatalog,
  fundCodeClaims,
  fundShareClasses,
  navHistory,
  user,
} from "@/lib/db/schema";
import { RECENT_MATCH_DAYS } from "@/lib/portfolio/account-check";
import { addDays } from "@/lib/portfolio/fund-windows";
import { makeTestDbContext } from "@/tests/db-helpers";

const A = "EXAMPLE-FUND-A";
const B = "EXAMPLE-FUND-B";
const D = "2026-06-30";

let ctx: DbContext;
const run = <T>(fn: () => T): T => runWithDbContext(ctx, fn) as T;
const as = <T>(userId: string | null, fn: () => T): T =>
  runWithDbContext({ ...ctx, userId }, fn) as T;

const bucket = (id: string, name = id) =>
  createBucket({ id, name, typeLabel: "Free", icon: "○", color: "#3b82f6", brokerage: "EXAMPLE" });

const row = (over: Partial<TransactionInsert> = {}): TransactionInsert => ({
  bucketId: "b1",
  ticker: A,
  kind: "buy",
  tradeDate: "2026-01-10",
  units: 100,
  amount: -1000,
  quoteSource: "market",
  ...over,
});
const cashRow = (over: Partial<TransactionInsert> = {}) =>
  row({
    ticker: "Savings",
    kind: "cash_balance",
    quoteSource: "cash",
    units: 5000,
    amount: 0,
    ...over,
  });
const record = (...rows: Partial<TransactionInsert>[]) =>
  run(() => insertTransactions(rows.map(row)));

const input = (
  holdings: HoldingFigure[],
  over: { cash?: CashFigure[]; complete?: boolean; asOf?: string; bucketId?: string } = {},
) => {
  const b = getBucket(over.bucketId ?? "b1");
  if (!b) throw new Error("no bucket");
  return {
    bucket: b,
    asOf: over.asOf ?? D,
    complete: over.complete ?? false,
    holdings,
    cash: over.cash ?? [],
  };
};
type Over = Parameters<typeof input>[1];
const compare = (holdings: HoldingFigure[], over?: Over) =>
  run(() => compareAccount(input(holdings, over)));
const save = (holdings: HoldingFigure[], over?: Over) =>
  run(() => saveAccountCheck(input(holdings, over), "screenshot"));
const TODAY = addDays(D, 5);
const status = (today = TODAY, bucketId = "b1") =>
  run(() => accountCheckStatuses([{ id: bucketId, name: bucketId }], today))[0];
const part = (name: string, today?: string) => status(today)?.parts.find((p) => p.name === name);
const causes = (item: { causes?: { cause: string }[] } | undefined) =>
  item?.causes?.map((c) => c.cause) ?? [];

const fund = (projId: string, ticker: string, className = "main", over = {}) => {
  ctx.marketDb
    .insert(fundCatalog)
    .values({ projId, abbrName: ticker, englishName: `Fund ${projId}`, status: "active", ...over })
    .onConflictDoNothing()
    .run();
  ctx.marketDb.insert(fundShareClasses).values({ projId, className, ticker }).run();
};
const nav = (ticker: string, date: string, value: number) =>
  ctx.marketDb
    .insert(navHistory)
    .values({ ticker: `thai_mutual_fund:${ticker}`, date, nav: value })
    .run();

beforeEach(() => {
  ctx = makeTestDbContext();
  run(() => bucket("b1"));
});

describe("comparing holdings", () => {
  it("reads the record as it was on the date, and changes nothing", () => {
    record({}, { tradeDate: "2026-07-02", units: 50, amount: -500 });
    const before = run(() => listHoldings());
    const r = compare([{ code: A.toLowerCase(), units: 100 }]);
    expect(r.matched).toMatchObject([{ name: A, record: 100, shown: 100 }]);
    expect(r.differs).toEqual([]);
    expect(run(() => listHoldings())).toEqual(before);
    expect(ctx.appDb.select().from(accountChecks).all()).toEqual([]);
  });

  it("finds a missed buy, with where to look, before anything is changed", () => {
    record({});
    const [item] = compare([{ code: A, units: 160 }]).differs;
    expect(item).toMatchObject({ record: 100, shown: 160, difference: 60 });
    expect(causes(item)).toEqual(["missing_in"]);
    expect(item.causes?.[0].text).toContain("2026-01-10");
  });

  it("reads a partial list as partial, and a complete one as all there is", () => {
    record({}, { ticker: B });
    const partial = compare([{ code: A, units: 100 }]);
    expect(partial.missingAtBroker).toEqual([]);
    expect(partial.notCompared).toMatchObject([{ name: B, reason: "not_listed" }]);
    const full = compare([{ code: A, units: 100 }], { complete: true });
    expect(full.missingAtBroker).toMatchObject([{ name: B, record: 100, shown: null }]);
    expect(full.notCompared).toEqual([]);
  });

  it("names a holding the record doesn't have, and the portfolio that does", () => {
    run(() => bucket("b2", "Other"));
    record({}, { bucketId: "b2", ticker: B });
    const r = compare([
      { code: A, units: 100 },
      { code: B, units: 100 },
    ]);
    expect(r.missingInRecord).toMatchObject([{ name: B, record: null, shown: 100 }]);
    expect(causes(r.missingInRecord[0])).toContain("other_portfolio");
  });

  it("takes figures shown with fewer decimals as equal, but not a real gap", () => {
    record({ units: 1234.5678 }, { ticker: B, units: 0.1234 });
    expect(compare([{ code: A, units: 1234.57 }]).matched).toHaveLength(1);
    expect(compare([{ code: A, units: 1234.56 }]).matched).toHaveLength(1);
    expect(compare([{ code: A, units: 1234.6 }]).matched).toHaveLength(0);
    expect(causes(compare([{ code: A, units: 1235 }]).differs[0])).toContain("rounding");
    // A hundredth of a coin is most of this holding.
    const small = compare([{ code: B, units: 0.12 }]);
    expect(small.matched).toHaveLength(0);
    expect(causes(small.differs[0])).toContain("rounding");
  });

  it("points at an order still settling, and at one dated later than the figures", () => {
    const [, recent] = record({}, { tradeDate: "2026-06-26", units: 25, amount: -250 });
    const settling = compare([{ code: A, units: 100 }]).differs[0];
    expect(settling.causes?.[0]).toMatchObject({ cause: "still_settling", rows: [recent.id] });
    const early = compare([{ code: A, units: 125 }], { asOf: "2026-06-25" }).differs[0];
    expect(early.causes?.[0]).toMatchObject({ cause: "recorded_later", rows: [recent.id] });
  });

  it("points at an order recorded twice, and at a split", () => {
    const rows = record(
      {},
      { tradeDate: "2026-02-10", units: 40 },
      { tradeDate: "2026-02-10", units: 40 },
    );
    expect(compare([{ code: A, units: 140 }]).differs[0].causes?.[0]).toMatchObject({
      cause: "recorded_twice",
      rows: [rows[1].id, rows[2].id],
    });
    expect(causes(compare([{ code: A, units: 360 }]).differs[0])).toContain("split");
  });

  it("refuses the same holding given twice", () => {
    record({});
    expect(() =>
      compare([
        { code: A, units: 50 },
        { code: A.toLowerCase(), units: 50 },
      ]),
    ).toThrow(CheckInputError);
  });

  it("says nothing about a date before the record starts", () => {
    record({ kind: "opening", tradeDate: "2026-07-01" });
    expect(compare([{ code: A, units: 80 }]).notCompared).toMatchObject([
      { name: A, reason: "starts_later" },
    ]);
  });
});

describe("units worked out from a baht figure", () => {
  const thai = { quoteSource: "thai_mutual_fund", units: null };

  it("compares a value-only balance by its price that day, and says the units are derived", () => {
    fund("P-A", A);
    nav(A, "2026-06-30", 10);
    record({ ...thai, kind: "opening", tradeDate: D, amount: 0, value: 1234.5 });
    expect(compare([{ code: A, units: 123.45 }]).matched).toHaveLength(1);
    expect(causes(compare([{ code: A, units: 125 }]).differs[0])).toContain("estimated_units");
  });

  it("doesn't compare an order still waiting for its price, and names it", () => {
    fund("P-A", A);
    const [, waiting] = record(
      { quoteSource: "thai_mutual_fund" },
      { ...thai, tradeDate: "2026-06-29", amount: -500 },
    );
    const r = compare([{ code: A, units: 150 }], { complete: true });
    expect(r.notCompared).toMatchObject([{ reason: "waiting_for_units", rows: [waiting.id] }]);
    expect(r.differs).toEqual([]);
    expect(r.missingAtBroker).toEqual([]);
  });

  it("counts a holding still waiting for its price as unmatched", () => {
    fund("P-A", B);
    record({}, { ...thai, ticker: B, tradeDate: "2026-06-29", amount: -500 });
    save([{ code: A, units: 100 }], { complete: true });
    expect(status()).toMatchObject({ status: "partly", lastMatched: null });
    expect(part(B)?.status).toBe("never");
  });

  it("drops a match when a corrected price moves the units behind it", () => {
    fund("P-A", A);
    nav(A, D, 10);
    record({ ...thai, kind: "opening", tradeDate: D, amount: 0, value: 1000 });
    save([{ code: A, units: 100 }]);
    expect(part(A)?.status).toBe("matched");
    ctx.marketDb.update(navHistory).set({ nav: 8 }).run();
    expect(part(A)).toMatchObject({ status: "changed", lastMatched: null });
  });
});

describe("fund codes", () => {
  const thai = { quoteSource: "thai_mutual_fund" };

  it("matches a renamed fund under its old and its new code", () => {
    fund("P-A", "EXAMPLE-NEW");
    ctx.marketDb
      .insert(fundCodeClaims)
      .values({
        codeKey: A,
        projId: "P-A",
        className: "main",
        source: "class_refresh",
        firstSeen: "2025-01-01",
        lastSeen: "2026-05-01",
      })
      .run();
    record(thai);
    for (const code of [A, "EXAMPLE-NEW"])
      expect(compare([{ code, units: 100 }], { complete: true })).toMatchObject({
        matched: [{ name: "EXAMPLE-NEW" }],
        missingInRecord: [],
        missingAtBroker: [],
      });
  });

  it("keeps a match when the fund is renamed after it", () => {
    fund("P-A", A);
    record(thai);
    save([{ code: A, units: 100 }]);
    ctx.marketDb
      .insert(fundCodeClaims)
      .values({
        codeKey: A,
        projId: "P-A",
        className: "main",
        source: "class_refresh",
        firstSeen: "2025-01-01",
        lastSeen: "2026-05-01",
      })
      .onConflictDoNothing()
      .run();
    ctx.marketDb.update(fundShareClasses).set({ ticker: "EXAMPLE-NEW" }).run();
    ctx.marketDb.update(fundCatalog).set({ abbrName: "EXAMPLE-NEW" }).run();
    expect(status().parts).toMatchObject([
      { name: "EXAMPLE-NEW", status: "matched", lastMatched: D },
    ]);
  });

  it("suggests the other share class of the same fund", () => {
    fund("P-A", `${A}-A`, "A", { abbrName: A });
    fund("P-A", `${A}-D`, "D");
    record({ ...thai, ticker: `${A}-A` });
    const r = compare([{ code: `${A}-D`, units: 100 }], { complete: true });
    expect(causes(r.missingInRecord[0])).toContain("other_class");
    expect(causes(r.missingAtBroker[0])).toContain("other_class");
  });

  it("reads a reused code as the fund open on the date", () => {
    ctx.marketDb
      .insert(fundCatalog)
      .values([
        {
          projId: "P-CLOSED",
          abbrName: A,
          englishName: "Closed",
          status: "inactive",
          initDate: "2025-01-01",
          cancelDate: "2026-03-31",
        },
        {
          projId: "P-LIVE",
          abbrName: A,
          englishName: "Live",
          status: "active",
          initDate: "2026-05-01",
        },
      ])
      .run();
    ctx.marketDb
      .insert(fundShareClasses)
      .values([
        { projId: "P-CLOSED", className: "main", ticker: null },
        { projId: "P-LIVE", className: "main", ticker: A },
      ])
      .run();
    record(
      { ...thai, tradeDate: "2025-02-01" },
      { ...thai, tradeDate: "2026-05-20", units: 30, amount: -300 },
    );
    const r = compare([{ code: A, units: 30 }], { complete: true });
    expect(r.matched).toMatchObject([{ name: A, fundProjId: "P-LIVE", record: 30 }]);
    // The closed fund's units are still in the record: its payout was never recorded.
    expect(r.missingAtBroker).toMatchObject([{ fundProjId: "P-CLOSED", record: 100 }]);
    expect(causes(r.missingAtBroker[0])[0]).toBe("fund_closed");
    // In March only the first fund could be meant.
    expect(compare([{ code: A, units: 100 }], { asOf: "2026-03-01" }).matched).toMatchObject([
      { fundProjId: "P-CLOSED" },
    ]);
    expect(compare([{ code: A, units: 100, fundProjId: "P-CLOSED" }]).matched).toHaveLength(1);
    // A pick the date and the record rule out is refused, never read as the other fund.
    run(() => bucket("b2"));
    record({ ...thai, bucketId: "b2", tradeDate: "2026-05-20" });
    expect(() =>
      compare([{ code: A, units: 100, fundProjId: "P-CLOSED" }], { bucketId: "b2" }),
    ).toThrow(CheckInputError);
  });

  it("finds a stock held under a code a fund has carried", () => {
    fund("P-A", "EXAMPLE-NEW");
    ctx.marketDb
      .insert(fundCodeClaims)
      .values({
        codeKey: A,
        projId: "P-A",
        className: "main",
        source: "class_refresh",
        firstSeen: "2025-01-01",
        lastSeen: "2026-05-01",
      })
      .run();
    record({});
    expect(compare([{ code: A, units: 100 }], { complete: true })).toMatchObject({
      matched: [{ name: A }],
      missingAtBroker: [],
    });
  });
});

describe("cash", () => {
  const cash = (account: string, balance: number, over: Partial<CashFigure> = {}) => ({
    cash: [{ account, balance, ...over }],
  });

  it("compares a foreign account in its own currency, and refuses a baht figure for it", () => {
    record(
      cashRow({ ticker: "Dollars", units: 200, value: 7000, tradeCurrency: "USD", fxToThb: 35 }),
    );
    expect(compare([], cash("Dollars", 200, { currency: "USD" })).matched).toMatchObject([
      { currency: "USD", record: 200 },
    ]);
    for (const over of [{}, { currency: "THB" }])
      expect(compare([], cash("Dollars", 7000, over)).notCompared).toMatchObject([
        { name: "Dollars", reason: "currency" },
      ]);
  });

  it("compares the full balance of a reserved account", () => {
    record(cashRow());
    run(() =>
      setAccountEarmark({ bucketId: "b1", ticker: "Savings", role: "reserved", amount: 2000 }),
    );
    expect(compare([], cash("savings", 5000)).matched).toMatchObject([{ record: 5000 }]);
  });

  it("checks an account split for a reserve as the one account it is at the bank", () => {
    record(cashRow(), cashRow({ ticker: "Emergency", units: 3000 }));
    run(() =>
      setAccountEarmark({ bucketId: "b1", ticker: "Emergency", role: "reserved", amount: null }),
    );
    const alone = compare([], cash("Savings", 8000)).differs[0];
    expect(alone.causes?.[0]).toMatchObject({ cause: "set_aside_account" });
    expect(alone.causes?.[0].text).toContain("reserved");
    const both = cash("Savings", 8000, { alsoCovers: ["Emergency"] });
    expect(compare([], both).matched).toMatchObject([{ together: ["Savings", "Emergency"] }]);
    save([], both);
    expect(status()).toMatchObject({ status: "matched", lastMatched: D });
    // They matched as one figure, so a change to either undoes both.
    record(
      cashRow({
        ticker: "Emergency",
        kind: "deposit",
        tradeDate: "2026-06-01",
        units: 10,
        amount: -10,
      }),
    );
    expect(status().parts.map((p) => p.status)).toEqual(["changed", "changed"]);
  });

  it("names the trades that never moved the account", () => {
    record(cashRow(), { tradeDate: "2026-02-01", amount: -1500 });
    const item = compare([], cash("Savings", 3500)).differs[0];
    expect(item.causes?.[0].cause).toBe("trade_not_moved_in_cash");
  });

  it("never counts an account left out as missing, even from a complete list", () => {
    record({}, cashRow());
    const r = compare([{ code: A, units: 100 }], { complete: true });
    expect(r.missingAtBroker).toEqual([]);
    expect(r.notCompared).toMatchObject([{ name: "Savings", reason: "no_balance" }]);
  });

  it("keeps two accounts of the same name in two portfolios apart", () => {
    run(() => bucket("b2"));
    record(cashRow(), cashRow({ bucketId: "b2", units: 700 }));
    save([], cash("Savings", 5000));
    expect(status()?.status).toBe("matched");
    expect(status(TODAY, "b2")).toMatchObject({ status: "never", lastMatched: null });
    expect(compare([], { ...cash("Savings", 700), bucketId: "b2" }).matched).toHaveLength(1);
  });

  it("keeps a match when only the account's name changes", () => {
    record(cashRow());
    save([], cash("Savings", 5000));
    run(() => editHoldingViaLedger(listHoldings()[0].id, { ticker: "Everyday" }));
    expect(status().parts).toMatchObject([{ name: "Everyday", status: "matched" }]);
  });
});

describe("when it last matched", () => {
  it("is the oldest of its parts, and unknown until all have matched", () => {
    record({}, { ticker: B });
    expect(status()).toMatchObject({ status: "never", lastMatched: null });
    save([{ code: A, units: 100 }]);
    expect(status()).toMatchObject({ status: "partly", lastMatched: null });
    save([{ code: B, units: 100 }], { asOf: "2026-06-20" });
    expect(status()).toMatchObject({ status: "matched", lastMatched: "2026-06-20" });
    expect(part(A)).toMatchObject({ lastMatched: D, figuresFrom: "screenshot", laterEntries: 0 });
  });

  it("stops being recent after the limit, or once something newer is recorded", () => {
    record({});
    save([{ code: A, units: 100 }]);
    expect(part(A, addDays(D, RECENT_MATCH_DAYS))?.status).toBe("matched");
    expect(part(A, addDays(D, RECENT_MATCH_DAYS + 1))?.status).toBe("old");
    record({ tradeDate: "2026-07-02" });
    expect(part(A)).toMatchObject({ status: "moved", lastMatched: D, laterEntries: 1 });
  });

  it("no longer holds once an entry behind it is added, edited or deleted, and an undo restores it", () => {
    const [first] = record({});
    save([{ code: A, units: 100 }]);
    const owned = ["b1"];
    const saved = run(() => getOwnedTransactions([first.id], owned));

    const [late] = record({ tradeDate: D, units: 1, amount: -10 });
    expect(part(A)).toMatchObject({ status: "changed", lastMatched: null });
    run(() => deleteTransaction(late.id, owned));
    expect(part(A)?.status).toBe("matched");

    // The cost alone changes the return, so it counts too; a note doesn't.
    run(() => updateTransaction(first.id, owned, { note: "seen" }));
    expect(part(A)?.status).toBe("matched");
    run(() => updateTransaction(first.id, owned, { amount: -900 }));
    expect(part(A)?.status).toBe("changed");
    run(() => restoreTransactions(saved, owned));
    expect(part(A)?.status).toBe("matched");
  });

  it("falls back to an older match that still holds", () => {
    record({});
    save([{ code: A, units: 100 }], { asOf: "2026-05-31" });
    save([{ code: A, units: 100 }]);
    record({ tradeDate: "2026-06-15" });
    expect(part(A)).toMatchObject({ status: "changed", lastMatched: "2026-05-31" });
  });

  it("still shows a holding whose entries were all deleted, until a full list settles it", () => {
    const [, b] = record({}, { ticker: B });
    save([
      { code: A, units: 100 },
      { code: B, units: 100 },
    ]);
    run(() => deleteTransactionsByIds([b.id], ["b1"]));
    expect(part(B)).toMatchObject({ status: "changed", lastMatched: null });
    expect(status()?.status).toBe("changed");
    save([{ code: A, units: 100 }], { complete: true, asOf: "2026-07-01" });
    expect(part(B)).toBeUndefined();
    expect(status()?.status).toBe("matched");
  });

  it("drops a holding sold since from the portfolio's parts", () => {
    record({}, { ticker: B });
    save([
      { code: A, units: 100 },
      { code: B, units: 100 },
    ]);
    record({ ticker: B, kind: "sell", tradeDate: "2026-07-01", amount: 1000 });
    expect(status()).toMatchObject({ status: "matched", parts: [{ name: A }] });
  });

  it("keeps a missed holding open until it is recorded and matches", () => {
    record({});
    save(
      [
        { code: A, units: 100 },
        { code: B, units: 40 },
      ],
      { complete: true },
    );
    expect(part(B)).toMatchObject({
      status: "differs",
      difference: { record: 0, shown: 40, asOf: D },
    });
    expect(status()?.status).toBe("differs");
    record({ ticker: B, units: 40, tradeDate: "2026-03-01" });
    expect(part(B)?.status).toBe("changed");
    save([{ code: B, units: 40 }]);
    expect(part(B)?.status).toBe("matched");
    expect(status()?.status).toBe("matched");
  });

  it("saves a repeat once, and the same figures again after a fix", () => {
    record({});
    expect(save([{ code: A, units: 110 }]).repeat).toBe(false);
    expect(save([{ code: A, units: 110 }]).repeat).toBe(true);
    record({ tradeDate: "2026-02-01", units: 10, amount: -100 });
    const again = save([{ code: A, units: 110 }]);
    expect(again.repeat).toBe(false);
    expect(part(A)?.status).toBe("matched");
    expect(ctx.appDb.select().from(accountChecks).all()).toHaveLength(2);
  });

  it("goes with its portfolio", () => {
    record({});
    save([{ code: A, units: 100 }]);
    run(() => deleteBucket("b1"));
    expect(ctx.appDb.select().from(accountChecks).all()).toEqual([]);
  });
});

describe("whose checks", () => {
  it("never reads, saves onto or removes another user's", () => {
    const at = new Date();
    for (const id of ["ann", "ben"]) {
      ctx.appDb
        .insert(user)
        .values({ id, name: id, email: `${id}@example.test`, createdAt: at, updatedAt: at })
        .run();
      as(id, () => {
        bucket(`p-${id}`);
        insertTransactions([row({ bucketId: `p-${id}` })]);
      });
    }
    const saved = as("ann", () =>
      saveAccountCheck(input([{ code: A, units: 100 }], { bucketId: "p-ann" }), "typed"),
    );
    expect(saved.rows).toMatchObject([{ userId: "ann" }]);
    const ids = saved.rows.map((r) => r.id);
    expect(as("ben", () => getBucket("p-ann"))).toBeUndefined();
    expect(as("ben", () => deleteAccountCheck(saved.rows[0].checkId, ids))).toBe(false);
    const theirs = as("ben", () => accountCheckStatuses([{ id: "p-ann", name: "x" }], TODAY));
    expect(theirs[0]?.parts.every((p) => p.status === "never") ?? true).toBe(true);
    expect(
      as("ben", () => accountCheckStatuses([{ id: "p-ben", name: "x" }], TODAY))[0].status,
    ).toBe("never");
    expect(as("ann", () => deleteAccountCheck(saved.rows[0].checkId, ids))).toBe(true);
  });

  it("works in a demo session, on the demo's own data", async () => {
    const demo = makeTestDbContext({ isDemo: true, sessionId: "demo" });
    const read = (await runWithDbContext(demo, async () => {
      bucket("b1");
      insertTransactions([row()]);
      saveAccountCheck(input([{ code: A, units: 100 }]), "typed");
      const tool = createAdvisorTools({ userId: null }).read_portfolio;
      return await tool.execute?.({}, { toolCallId: "t", messages: [] });
    })) as PortfolioOutput;
    expect(read.accountChecks).toMatchObject([{ portfolio: "b1", lastMatched: D }]);
    expect(ctx.appDb.select().from(accountChecks).all()).toEqual([]);
  });
});

describe("a stock listed in Thailand", () => {
  // Brokers show the plain code (EXTH); the ledger holds it as EXTH.BK.
  it("matches the plain code the broker shows", () => {
    record({ ticker: "EXTH.BK", units: 100 });
    const r = compare([{ code: "EXTH", units: 100 }], { complete: true });
    expect(r.matched.map((m) => m.name)).toEqual(["EXTH.BK"]);
    expect([...r.missingInRecord, ...r.missingAtBroker]).toEqual([]);
    save([{ code: "exth", units: 100 }], { complete: true });
    expect(part("EXTH.BK")?.status).toBe("matched");
  });

  it("reads the plain code as the holding recorded under it, when there is one", () => {
    record({ ticker: "EXTH", units: 40 }, { ticker: "EXTH.BK", units: 100 });
    const r = compare([
      { code: "EXTH", units: 40 },
      { code: "EXTH.BK", units: 100 },
    ]);
    expect(r.matched.map((m) => m.name).sort()).toEqual(["EXTH", "EXTH.BK"]);
  });

  it("is refused when both codes are given for one holding", () => {
    record({ ticker: "EXTH.BK", units: 100 });
    expect(() =>
      compare([
        { code: "EXTH", units: 100 },
        { code: "EXTH.BK", units: 100 },
      ]),
    ).toThrow(CheckInputError);
  });

  it("is found in another portfolio by its plain code", () => {
    run(() => bucket("b-other", "Elsewhere"));
    record({ bucketId: "b-other", ticker: "EXTH.BK", units: 100 });
    const r = compare([{ code: "EXTH", units: 100 }]);
    expect(causes(r.missingInRecord[0])).toContain("other_portfolio");
  });
});
