import { describe, expect, it } from "vitest";
import {
  type CostBasisMethod,
  compareTxns,
  foldTickerCase,
  type LedgerTxn,
  reduceLots,
  sumPositions,
} from "./lots";

// Synthetic data only (EXAMPLE-FUND-*), never real fund codes.
const A = "EXAMPLE-FUND-A";
const B = "EXAMPLE-FUND-B";

function tx(p: Partial<LedgerTxn> & Pick<LedgerTxn, "kind" | "amount">): LedgerTxn {
  return { ticker: A, tradeDate: "2024-01-01", ...p };
}

describe("reduceLots — average cost", () => {
  it("removes basis PROPORTIONALLY on a partial sell (avgCost × unitsSold)", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }), // avg 10
      tx({ kind: "buy", units: 100, amount: -2000, tradeDate: "2024-02-01" }), // avg 15
      tx({ kind: "sell", units: 100, amount: 1800, tradeDate: "2024-03-01" }),
    ]);
    expect(r.realized).toHaveLength(1);
    // costRemoved = 15 × 100 = 1500, NOT proceeds (1800) and NOT units×currentNAV.
    expect(r.realized[0].costRemoved).toBeCloseTo(1500, 6);
    expect(r.realized[0].realizedGain).toBeCloseTo(300, 6);
    expect(r.realizedTotal).toBeCloseTo(300, 6);
    const pos = r.positions[0];
    expect(pos.units).toBeCloseTo(100, 6);
    expect(pos.costBasis).toBeCloseTo(1500, 6);
    expect(pos.avgCost).toBeCloseTo(15, 6);
  });

  it("resets the average after a full exit (no stale blend on re-buy)", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "sell", units: 100, amount: 1200, tradeDate: "2024-02-01" }),
      tx({ kind: "buy", units: 50, amount: -2000, tradeDate: "2024-03-01" }),
    ]);
    expect(r.realizedTotal).toBeCloseTo(200, 6);
    // Fresh basis 2000/50 = 40, not blended with the old 10.
    expect(r.positions[0].avgCost).toBeCloseTo(40, 6);
  });

  it("flags an oversell and never goes to negative basis", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "sell", units: 150, amount: 1500, tradeDate: "2024-02-01" }),
    ]);
    expect(r.warnings.some((w) => w.code === "oversell")).toBe(true);
    // Only the 100 held units are costed out: 1500 − 1000 = 500.
    expect(r.realized[0].realizedGain).toBeCloseTo(500, 6);
    expect(r.positions).toHaveLength(0); // fully exited
  });

  it("scales units (and halves per-unit cost) on a split, basis unchanged", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }), // avg 10
      tx({ kind: "split", units: 2, amount: 0, tradeDate: "2024-02-01" }), // 2-for-1
      tx({ kind: "sell", units: 100, amount: 600, tradeDate: "2024-03-01" }),
    ]);
    // After split: 200 units, basis 1000, avg 5. Sell 100 → cost 500, gain 100.
    expect(r.realized[0].costRemoved).toBeCloseTo(500, 6);
    expect(r.realized[0].realizedGain).toBeCloseTo(100, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(5, 6);
  });

  it("treats a reinvested dividend as a basis-adding buy (no income line)", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "reinvest", units: 10, amount: -100, tradeDate: "2024-02-01" }),
    ]);
    expect(r.income).toHaveLength(0);
    expect(r.positions[0].units).toBeCloseTo(110, 6);
    expect(r.positions[0].costBasis).toBeCloseTo(1100, 6);
  });

  it("books a cash dividend as income, not a capital gain", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "dividend", amount: 50, tradeDate: "2024-02-01" }),
    ]);
    expect(r.realized).toHaveLength(0);
    expect(r.incomeTotal).toBeCloseTo(50, 6);
    expect(r.positions[0].units).toBeCloseTo(100, 6); // unchanged
  });

  it("books a standalone fee as an expense, not a basis change", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "fee", amount: -20, tradeDate: "2024-02-01" }),
    ]);
    expect(r.realized).toHaveLength(0);
    expect(r.expenseTotal).toBeCloseTo(20, 6);
    expect(r.positions[0].costBasis).toBeCloseTo(1000, 6); // unchanged
  });

  it("is order-independent — shuffled input yields identical realized output", () => {
    const txns: LedgerTxn[] = [
      tx({ id: 1, kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ id: 3, kind: "sell", units: 50, amount: 700, tradeDate: "2024-03-01" }),
      tx({ id: 2, kind: "buy", units: 100, amount: -2000, tradeDate: "2024-02-01" }), // backfilled
    ];
    const inOrder = reduceLots(txns);
    const shuffled = reduceLots([txns[2], txns[0], txns[1]]);
    // At the (date-sorted) sell, avg = (1000+2000)/200 = 15 → cost 750, gain −50.
    expect(inOrder.realized[0].realizedGain).toBeCloseTo(-50, 6);
    expect(shuffled.realized[0].realizedGain).toBeCloseTo(-50, 6);
    expect(shuffled.realizedTotal).toBeCloseTo(inOrder.realizedTotal, 9);
  });
});

describe("reduceLots — FIFO vs average divergence", () => {
  const txns: LedgerTxn[] = [
    tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }), // lot @ 10
    tx({ kind: "buy", units: 100, amount: -2000, tradeDate: "2024-02-01" }), // lot @ 20
    tx({ kind: "sell", units: 100, amount: 1800, tradeDate: "2024-03-01" }),
  ];

  it("FIFO consumes the oldest lot first", () => {
    const r = reduceLots(txns, "fifo");
    // Oldest lot cost 10 × 100 = 1000 → gain 800; remaining lot @ 20.
    expect(r.realized[0].costRemoved).toBeCloseTo(1000, 6);
    expect(r.realized[0].realizedGain).toBeCloseTo(800, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(20, 6);
  });

  it("average differs from FIFO on the same ledger", () => {
    const avg = reduceLots(txns, "average");
    const fifo = reduceLots(txns, "fifo");
    expect(avg.realizedTotal).toBeCloseTo(300, 6);
    expect(fifo.realizedTotal).toBeCloseTo(800, 6);
    expect(avg.realizedTotal).not.toBeCloseTo(fifo.realizedTotal, 1);
  });

  it("FIFO rescales each lot on a split", () => {
    const r = reduceLots(
      [
        tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
        tx({ kind: "split", units: 2, amount: 0, tradeDate: "2024-02-01" }),
        tx({ kind: "sell", units: 100, amount: 600, tradeDate: "2024-03-01" }),
      ],
      "fifo",
    );
    expect(r.realized[0].costRemoved).toBeCloseTo(500, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(5, 6);
  });
});

describe("reduceLots — anchors (opening / snapshot)", () => {
  it("a costed opening sets the position and counts toward net-invested", () => {
    const r = reduceLots([
      tx({ kind: "opening", units: 100, pricePerUnit: 10, amount: -1000, tradeDate: "2024-01-01" }),
    ]);
    expect(r.positions[0].units).toBeCloseTo(100, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(10, 6);
    expect(r.positions[0].costBasis).toBeCloseTo(1000, 6);
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(1000, 6);
  });

  it("an opening discards drift before it (anchor semantics)", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 999, amount: -9999, tradeDate: "2024-01-01" }),
      tx({ kind: "opening", units: 100, pricePerUnit: 10, amount: -1000, tradeDate: "2024-02-01" }),
    ]);
    // The pre-anchor buy is discarded; the opening is the truth.
    expect(r.positions[0].units).toBeCloseTo(100, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(10, 6);
  });

  it("an uncosted opening is held but cost-unknown (graceful degradation)", () => {
    const r = reduceLots([tx({ kind: "opening", units: 100, amount: 0, tradeDate: "2024-01-01" })]);
    expect(r.positions[0].units).toBeCloseTo(100, 6);
    expect(r.positions[0].avgCost).toBeNull();
    expect(r.positions[0].costBasis).toBeNull();
    expect(r.warnings.some((w) => w.code === "cost_unknown")).toBe(true);
    // Unknown cost contributes 0 to the aggregate basis, and no contribution.
    expect(r.basisTimeline.at(-1)?.costBasis).toBeCloseTo(0, 6);
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(0, 6);
  });

  it("a value-only snapshot carries the prior per-unit cost forward", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }), // avg 10
      tx({ kind: "snapshot", units: 120, amount: 0, tradeDate: "2024-06-01" }), // value-only restatement
    ]);
    // Units snap to 120; per-unit cost (10) carried → basis 1200, NOT destroyed.
    expect(r.positions[0].units).toBeCloseTo(120, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(10, 6);
    expect(r.positions[0].costBasis).toBeCloseTo(1200, 6);
  });

  it("a snapshot with an avg cost resets the basis", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }), // avg 10
      tx({ kind: "snapshot", units: 100, pricePerUnit: 25, amount: 0, tradeDate: "2024-06-01" }),
    ]);
    expect(r.positions[0].avgCost).toBeCloseTo(25, 6);
    expect(r.positions[0].costBasis).toBeCloseTo(2500, 6);
  });

  it("a snapshot is never a realized event even when it lowers units", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "snapshot", units: 60, amount: 0, tradeDate: "2024-06-01" }),
    ]);
    expect(r.realized).toHaveLength(0); // restatement, not a sale
    expect(r.positions[0].units).toBeCloseTo(60, 6);
  });

  it("a value-only snapshot on an unknown-cost position stays unknown", () => {
    const r = reduceLots([
      tx({ kind: "opening", units: 100, amount: 0, tradeDate: "2024-01-01" }), // uncosted
      tx({ kind: "snapshot", units: 80, amount: 0, tradeDate: "2024-06-01" }), // no cost to carry
    ]);
    expect(r.positions[0].units).toBeCloseTo(80, 6);
    expect(r.positions[0].avgCost).toBeNull();
  });

  // Opening vs restatement is decided by prior STATE, not the stored kind — so the
  // ledger self-heals if the original opening is deleted, and a ledger of pure
  // balances still gets a real opening.
  it("a balance on a fresh position is the opening even if stored as a snapshot", () => {
    // e.g. the user deleted the first balance, leaving only this later one.
    const r = reduceLots([
      tx({ kind: "snapshot", units: 130, pricePerUnit: 10, amount: 0, tradeDate: "2024-06-01" }),
    ]);
    expect(r.positions[0].units).toBeCloseTo(130, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(10, 6);
    expect(r.positions[0].costBasis).toBeCloseTo(1300, 6);
    // Counts as the opening contribution (not skipped as a restatement).
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(1300, 6);
  });

  it("a re-stated balance counts the INCREASE in cost basis as money added", () => {
    // Finnomena-style: units 100→130 and avg cost 10→10.5 ⇒ basis 1000→1365.
    const r = reduceLots([
      tx({ kind: "opening", units: 100, pricePerUnit: 10, amount: 0, tradeDate: "2024-01-01" }),
      tx({ kind: "snapshot", units: 130, pricePerUnit: 10.5, amount: 0, tradeDate: "2024-06-01" }),
    ]);
    expect(r.positions[0].units).toBeCloseTo(130, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(10.5, 6);
    // +365 of basis ⇒ +365 invested (the rest of any value change is market).
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(1365, 6);
  });

  it("a re-stated balance at the SAME cost basis adds nothing (pure market move)", () => {
    const r = reduceLots([
      tx({ kind: "opening", units: 100, pricePerUnit: 10, amount: 0, tradeDate: "2024-01-01" }),
      tx({ kind: "snapshot", units: 100, pricePerUnit: 10, amount: 0, tradeDate: "2024-06-01" }),
    ]);
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(1000, 6); // unchanged
  });

  it("a value-only re-state to MORE units counts the added units at the carried cost", () => {
    const r = reduceLots([
      tx({ kind: "opening", units: 100, pricePerUnit: 10, amount: 0, tradeDate: "2024-01-01" }),
      tx({ kind: "snapshot", units: 130, amount: 0, tradeDate: "2024-06-01" }), // value-only, cost carried = 10
    ]);
    expect(r.positions[0].units).toBeCloseTo(130, 6); // latest balance wins
    expect(r.positions[0].avgCost).toBeCloseTo(10, 6); // carried forward
    // 30 extra units × carried cost 10 = +300 added.
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(1300, 6);
  });

  it("flow #2 — opening balance then track forward (realized gain off the opening basis)", () => {
    const r = reduceLots([
      tx({ kind: "opening", units: 100, pricePerUnit: 10, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "buy", units: 100, amount: -2000, tradeDate: "2024-02-01" }), // avg now 15
      tx({ kind: "sell", units: 100, amount: 1800, tradeDate: "2024-03-01" }),
    ]);
    // Blended avg 15 → cost out 1500, gain 300; 100 units left at avg 15.
    expect(r.realized[0].realizedGain).toBeCloseTo(300, 6);
    expect(r.positions[0].units).toBeCloseTo(100, 6);
    expect(r.positions[0].avgCost).toBeCloseTo(15, 6);
  });
});

describe("reduceLots — multi-ticker", () => {
  it("keeps positions independent and aggregates the basis timeline", () => {
    const r = reduceLots([
      { ticker: A, kind: "buy", units: 10, amount: -100, tradeDate: "2024-01-01" },
      { ticker: B, kind: "buy", units: 5, amount: -250, tradeDate: "2024-01-02" },
    ]);
    expect(r.positions).toHaveLength(2);
    // Last timeline point = sum of both bases.
    expect(r.basisTimeline.at(-1)?.costBasis).toBeCloseTo(350, 6);
    expect(r.basisTimeline.at(-1)?.netInvested).toBeCloseTo(350, 6);
  });
});

describe("reduceLots — positionTimeline (point-in-time replay)", () => {
  it("checkpoints units and basis after each event, per ticker", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "buy", units: 100, amount: -2000, tradeDate: "2024-02-01" }),
      tx({ kind: "sell", units: 50, amount: 900, tradeDate: "2024-03-01" }),
    ]);
    const cps = r.positionTimeline.get(A);
    expect(cps).toHaveLength(3);
    expect(cps?.[0]).toEqual({ date: "2024-01-01", units: 100, costBasis: 1000 });
    expect(cps?.[1]).toEqual({ date: "2024-02-01", units: 200, costBasis: 3000 });
    // Sell removes 50 × avg 15 = 750 basis.
    expect(cps?.[2].units).toBeCloseTo(150, 6);
    expect(cps?.[2].costBasis).toBeCloseTo(2250, 6);
  });

  it("anchors RESET the running position at their date", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "snapshot", units: 80, amount: 0, tradeDate: "2024-06-01" }),
    ]);
    const cps = r.positionTimeline.get(A);
    expect(cps?.[1].units).toBe(80);
    // Value-only snapshot carries the prior per-unit cost: 80 × 10.
    expect(cps?.[1].costBasis).toBeCloseTo(800, 6);
  });

  it("records the zero-unit checkpoint on a full exit", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "sell", units: 100, amount: 1500, tradeDate: "2024-02-01" }),
    ]);
    const cps = r.positionTimeline.get(A);
    expect(cps?.[1]).toEqual({ date: "2024-02-01", units: 0, costBasis: 0 });
  });

  it("reports null basis while cost is unknown (uncosted opening)", () => {
    const r = reduceLots([tx({ kind: "opening", units: 100, amount: 0, tradeDate: "2024-01-01" })]);
    const cps = r.positionTimeline.get(A);
    expect(cps?.[0].units).toBe(100);
    expect(cps?.[0].costBasis).toBeNull();
  });

  it("checkpoints agree with the terminal fold (last checkpoint == positions)", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 100, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ kind: "split", units: 2, amount: 0, tradeDate: "2024-02-01" }),
      tx({ kind: "sell", units: 60, amount: 500, tradeDate: "2024-03-01" }),
      tx({ kind: "dividend", amount: 12, tradeDate: "2024-04-01" }),
    ]);
    const last = r.positionTimeline.get(A)?.at(-1);
    const pos = r.positions[0];
    expect(last?.units).toBeCloseTo(pos.units, 9);
    expect(last?.costBasis).toBeCloseTo(pos.costBasis ?? Number.NaN, 9);
    // The no-op dividend still checkpoints (same state, later date).
    expect(last?.date).toBe("2024-04-01");
  });
});

describe("reduceLots — cash holdings (issue #149)", () => {
  const CASH = "SAVINGS";
  // A cash event's `units` is the NATIVE amount; the THB `amount` carries the
  // contribution (signed elsewhere). reduceLots reads units for the position.
  it("a deposit folds to a cash position at face (units = native, avg cost 1)", () => {
    const r = reduceLots([tx({ ticker: CASH, kind: "deposit", units: 500, amount: -500 })]);
    const pos = r.positions.find((p) => p.ticker === CASH);
    expect(pos?.units).toBeCloseTo(500, 9);
    expect(pos?.avgCost).toBeCloseTo(1, 9);
    expect(pos?.costBasis).toBeCloseTo(500, 9);
    // Cash never produces realized gains, income, or expenses.
    expect(r.realized).toEqual([]);
    expect(r.income).toEqual([]);
    expect(r.expenses).toEqual([]);
  });

  it("a withdraw reduces the cash position at face", () => {
    const r = reduceLots([
      tx({ ticker: CASH, kind: "deposit", units: 500, amount: -500, tradeDate: "2024-01-01" }),
      tx({ ticker: CASH, kind: "withdraw", units: 200, amount: 200, tradeDate: "2024-02-01" }),
    ]);
    const pos = r.positions.find((p) => p.ticker === CASH);
    expect(pos?.units).toBeCloseTo(300, 9);
    expect(pos?.avgCost).toBeCloseTo(1, 9);
  });

  it("a cash_balance restates the position to the asserted native balance", () => {
    const r = reduceLots([
      tx({ ticker: CASH, kind: "deposit", units: 500, amount: -500, tradeDate: "2024-01-01" }),
      // The asserted balance arrives as units (resolved upstream from value ÷ 1).
      tx({ ticker: CASH, kind: "cash_balance", units: 1200, amount: 0, tradeDate: "2024-03-01" }),
    ]);
    const pos = r.positions.find((p) => p.ticker === CASH);
    expect(pos?.units).toBeCloseTo(1200, 9);
    expect(pos?.avgCost).toBeCloseTo(1, 9);
  });

  it("carries a foreign account's basis in THB at each row's trade-date rate", () => {
    // $1,000 at ฿30, then $500 at ฿34 → basis ฿47,000 on $1,500 (avg ฿31.33/USD).
    const r = reduceLots([
      tx({
        ticker: CASH,
        kind: "deposit",
        units: 1000,
        amount: -30_000,
        fxToThb: 30,
        tradeDate: "2024-01-01",
      }),
      tx({
        ticker: CASH,
        kind: "deposit",
        units: 500,
        amount: -17_000,
        fxToThb: 34,
        tradeDate: "2024-02-01",
      }),
      // A withdraw removes basis at the running average, not at that day's rate.
      tx({
        ticker: CASH,
        kind: "withdraw",
        units: 300,
        amount: 10_500,
        fxToThb: 35,
        tradeDate: "2024-03-01",
      }),
    ]);
    const pos = r.positions.find((p) => p.ticker === CASH);
    expect(pos?.units).toBeCloseTo(1200, 9);
    expect(pos?.costBasis).toBeCloseTo((47_000 / 1500) * 1200, 6);
    expect(r.realized).toEqual([]);
  });

  it("a foreign cash_balance anchors its basis at the trade-date rate", () => {
    const r = reduceLots([
      tx({ ticker: CASH, kind: "cash_balance", units: 2000, amount: 0, fxToThb: 33.5 }),
    ]);
    const pos = r.positions.find((p) => p.ticker === CASH);
    expect(pos?.units).toBeCloseTo(2000, 9);
    expect(pos?.avgCost).toBeCloseTo(33.5, 9);
    expect(pos?.costBasis).toBeCloseTo(67_000, 6);
  });

  it("does not let cash contribute to a fund position in the same ledger", () => {
    const r = reduceLots([
      tx({ kind: "buy", units: 10, amount: -1000, tradeDate: "2024-01-01" }),
      tx({ ticker: CASH, kind: "deposit", units: 500, amount: -500, tradeDate: "2024-01-02" }),
    ]);
    const fund = r.positions.find((p) => p.ticker === A);
    const cash = r.positions.find((p) => p.ticker === CASH);
    expect(fund?.units).toBeCloseTo(10, 9);
    expect(cash?.units).toBeCloseTo(500, 9);
  });
});

describe("reduceLots — several portfolios in one ledger", () => {
  it("replays the summed position at every event, its cost unknown while one part's is", () => {
    const r = reduceLots([
      tx({ bucketId: "p1", kind: "buy", units: 10, amount: -100, tradeDate: "2024-01-01" }),
      tx({ bucketId: "p2", kind: "opening", units: 5, amount: 0, tradeDate: "2024-01-02" }),
      tx({ bucketId: "p1", kind: "sell", units: 4, amount: 60, tradeDate: "2024-01-03" }),
      tx({ bucketId: "p2", kind: "sell", units: 5, amount: 80, tradeDate: "2024-01-04" }),
      tx({ bucketId: "p2", kind: "buy", units: 2, amount: -40, tradeDate: "2024-01-05" }),
    ]);
    // p2's full exit clears its unknown cost, so its next buy is known again.
    expect(r.positionTimeline.get(A)).toEqual([
      { date: "2024-01-01", units: 10, costBasis: 100 },
      { date: "2024-01-02", units: 15, costBasis: null },
      { date: "2024-01-03", units: 11, costBasis: null },
      { date: "2024-01-04", units: 6, costBasis: 60 },
      { date: "2024-01-05", units: 8, costBasis: 100 },
    ]);
    expect(r.positions).toEqual([{ ticker: A, units: 8, costBasis: 100, avgCost: 12.5 }]);
    expect(r.positionsByBucket).toEqual([
      { bucketId: "p1", ticker: A, units: 6, costBasis: 60, avgCost: 10 },
      { bucketId: "p2", ticker: A, units: 2, costBasis: 40, avgCost: 20 },
    ]);
  });
});

const METHODS: CostBasisMethod[] = ["average", "fifo"];
/** Rows one day apart, in the order given. */
const daily = (...rows: Parameters<typeof tx>[0][]): LedgerTxn[] =>
  rows.map((r, i) => tx({ tradeDate: `2024-01-${String(i + 1).padStart(2, "0")}`, ...r }));

describe.each(METHODS)("reduceLots — rules shared by both methods (%s)", (method) => {
  const fold = (...rows: Parameters<typeof tx>[0][]) => reduceLots(daily(...rows), method);
  const last = (r: ReturnType<typeof reduceLots>) => r.basisTimeline.at(-1);

  it("reports every line of a buy, sell, dividend and fee", () => {
    const r = fold(
      { id: 1, kind: "buy", units: 10, amount: -100 },
      { id: 2, kind: "sell", units: 4, amount: 60 },
      { id: 3, kind: "dividend", amount: 5 },
      { id: 4, kind: "fee", amount: -2 },
    );
    const { returnEntries, ...rest } = r;
    expect(returnEntries.map((e) => [e.leftOut, e.costAdded])).toEqual(Array(4).fill([false, 0]));
    expect(rest).toEqual({
      method,
      positions: [{ ticker: A, units: 6, costBasis: 60, avgCost: 10 }],
      positionsByBucket: [{ bucketId: "", ticker: A, units: 6, costBasis: 60, avgCost: 10 }],
      realized: [
        {
          id: 2,
          ticker: A,
          tradeDate: "2024-01-02",
          unitsSold: 4,
          proceeds: 60,
          costRemoved: 40,
          realizedGain: 20,
        },
      ],
      realizedTotal: 20,
      income: [{ ticker: A, tradeDate: "2024-01-03", amount: 5 }],
      incomeTotal: 5,
      expenses: [{ ticker: A, tradeDate: "2024-01-04", amount: 2 }],
      expenseTotal: 2,
      warnings: [],
      basisTimeline: [
        { date: "2024-01-01", costBasis: 100, netInvested: 100 },
        { date: "2024-01-02", costBasis: 60, netInvested: 40 },
        { date: "2024-01-03", costBasis: 60, netInvested: 40 },
        { date: "2024-01-04", costBasis: 60, netInvested: 40 },
      ],
      positionTimeline: new Map([
        [
          A,
          [
            { date: "2024-01-01", units: 10, costBasis: 100 },
            { date: "2024-01-02", units: 6, costBasis: 60 },
            { date: "2024-01-03", units: 6, costBasis: 60 },
            { date: "2024-01-04", units: 6, costBasis: 60 },
          ],
        ],
      ]),
      costCoverage: { noCostFunds: [], hasKnownCost: true },
    });
  });

  it("folds fractions of a unit like any other amount", () => {
    const r = fold(
      { kind: "buy", units: 0.5, amount: -5 },
      { kind: "split", units: 0.5, amount: 0 },
      { kind: "sell", units: 0.125, amount: 4 },
      { kind: "snapshot", units: 0.25, pricePerUnit: 0.5, amount: 0 },
    );
    expect(r.positionTimeline.get(A)).toEqual([
      { date: "2024-01-01", units: 0.5, costBasis: 5 },
      { date: "2024-01-02", units: 0.25, costBasis: 5 },
      { date: "2024-01-03", units: 0.125, costBasis: 2.5 },
      { date: "2024-01-04", units: 0.25, costBasis: 0.125 },
    ]);
    const cash = fold(
      { kind: "deposit", units: 0.5, amount: -0.25, fxToThb: 0.5 },
      { kind: "withdraw", units: 0.25, amount: 0.125 },
      { kind: "cash_balance", units: 0.75, amount: 0, fxToThb: 0.5 },
    );
    expect(cash.positionTimeline.get(A)).toEqual([
      { date: "2024-01-01", units: 0.5, costBasis: 0.25 },
      { date: "2024-01-02", units: 0.25, costBasis: 0.125 },
      { date: "2024-01-03", units: 0.75, costBasis: 0.375 },
    ]);
    expect(cash.basisTimeline.map((p) => p.netInvested)).toEqual([0, 0, 0]);
  });

  it.each([undefined, null, 0, -3])(
    "skips a trade or split whose units are %s, with a warning",
    (units) => {
      const r = fold(
        { kind: "buy", units: 10, amount: -100 },
        { kind: "buy", units, amount: -50 },
        { kind: "sell", units, amount: 50 },
        { kind: "split", units, amount: 0 },
      );
      expect(r.positions).toEqual([{ ticker: A, units: 10, costBasis: 100, avgCost: 10 }]);
      expect(r.realized).toEqual([]);
      expect(last(r)?.netInvested).toBe(100);
      expect(r.warnings).toEqual([
        {
          code: "missing_units",
          ticker: A,
          tradeDate: "2024-01-02",
          detail: "buy has no positive units",
        },
        {
          code: "missing_units",
          ticker: A,
          tradeDate: "2024-01-03",
          detail: "sell has no positive units",
        },
        {
          code: "missing_ratio",
          ticker: A,
          tradeDate: "2024-01-04",
          detail: "split has no positive ratio (set units = post:pre ratio)",
        },
      ]);
    },
  );

  it.each([undefined, null, 0, -3])("ignores a cash move whose units are %s", (units) => {
    const r = fold(
      { kind: "deposit", units: 10, amount: -10 },
      { kind: "deposit", units, amount: 0 },
      { kind: "withdraw", units, amount: 0 },
    );
    expect(r.positions).toEqual([{ ticker: A, units: 10, costBasis: 10, avgCost: 1 }]);
    expect(r.warnings).toEqual([]);
  });

  it.each([undefined, null, 0, -3])("clears the position on a balance of %s units", (units) => {
    for (const kind of ["opening", "snapshot"] as const) {
      const r = fold(
        { kind: "buy", units: 10, amount: -100 },
        { ticker: B, kind: "buy", units: 1, amount: -7 },
        { kind, units, pricePerUnit: 5, amount: 0 },
      );
      expect(r.positions.map((p) => p.ticker)).toEqual([B]);
      expect(r.positionTimeline.get(A)?.at(-1)).toMatchObject({ units: 0, costBasis: 0 });
      expect(last(r)).toMatchObject({ costBasis: 7, netInvested: 7 });
      expect(r.warnings).toEqual([]);
    }
    const cash = fold(
      { kind: "deposit", units: 10, amount: -10 },
      { kind: "cash_balance", units, amount: 0, fxToThb: 30 },
    );
    expect(cash.positions).toEqual([]);
    expect(cash.positionTimeline.get(A)?.at(-1)).toMatchObject({ units: 0, costBasis: 0 });
  });

  it("starts a fresh known cost after a zero balance clears an unknown one", () => {
    const r = fold(
      { kind: "opening", units: 10, amount: 0 },
      { kind: "snapshot", units: 0, amount: 0 },
      { kind: "buy", units: 4, amount: -80 },
    );
    expect(r.positions).toEqual([{ ticker: A, units: 4, costBasis: 80, avgCost: 20 }]);
  });

  it("keeps the cost unknown through buys, splits and partial sells", () => {
    const r = fold(
      { ticker: B, kind: "buy", units: 1, amount: -7 },
      { kind: "opening", units: 10, amount: 0 },
      { kind: "buy", units: 5, amount: -100 },
      { kind: "split", units: 2, amount: 0 },
      { kind: "sell", units: 12, amount: 90 },
    );
    expect(r.positions).toEqual([
      { ticker: A, units: 18, costBasis: null, avgCost: null },
      { ticker: B, units: 1, costBasis: 7, avgCost: 7 },
    ]);
    expect(r.realized).toEqual([]);
    expect(r.basisTimeline.map((p) => p.costBasis)).toEqual([7, 7, 7, 7, 7]);
    expect(r.warnings).toEqual([
      {
        code: "cost_unknown",
        ticker: A,
        tradeDate: "2024-01-02",
        detail: "opening has no average cost — gains and return are unavailable until you add one",
      },
    ]);
  });

  it.each([undefined, null, 0, -4])("reads a balance's average cost of %s as not given", (p) => {
    const carried = fold(
      { kind: "buy", units: 10, amount: -100 },
      { kind: "snapshot", units: 12, pricePerUnit: p, amount: 0 },
    );
    expect(carried.positions).toEqual([{ ticker: A, units: 12, costBasis: 120, avgCost: 10 }]);
    expect(carried.warnings).toEqual([]);
    const fresh = fold({ kind: "opening", units: 12, pricePerUnit: p, amount: 0 });
    expect(fresh.positions).toEqual([{ ticker: A, units: 12, costBasis: null, avgCost: null }]);
  });

  it("has no cost to carry onto a balance entered after a full exit", () => {
    const r = fold(
      { kind: "buy", units: 10, amount: -100 },
      { kind: "sell", units: 10, amount: 150 },
      { kind: "snapshot", units: 5, amount: 0 },
    );
    expect(r.positions).toEqual([{ ticker: A, units: 5, costBasis: null, avgCost: null }]);
  });

  it("carries the average of several buys onto a balance without a cost", () => {
    const r = fold(
      { kind: "buy", units: 10, amount: -100 },
      { kind: "buy", units: 10, amount: -300 },
      { kind: "snapshot", units: 40, amount: 0 },
    );
    expect(r.positions).toEqual([{ ticker: A, units: 40, costBasis: 800, avgCost: 20 }]);
    expect(last(r)).toEqual({ date: "2024-01-03", costBasis: 800, netInvested: 800 });
  });

  it("flags selling more than is held, and only that", () => {
    const r = fold(
      { kind: "buy", units: 10, amount: -100 },
      { kind: "buy", units: 10, amount: -100 },
      { kind: "sell", units: 20, amount: 300 },
      { kind: "sell", units: 5, amount: 40 },
      { kind: "buy", units: 2, amount: -30 },
      { kind: "sell", units: 3, amount: 50 },
    );
    const oversell = (day: number, sold: number, held: number) => ({
      code: "oversell",
      ticker: A,
      tradeDate: `2024-01-0${day}`,
      detail: `sold ${sold} units but only ${held} held`,
    });
    expect(r.warnings).toEqual([oversell(4, 5, 0), oversell(6, 3, 2)]);
    expect(r.realized.map((e) => [e.unitsSold, e.costRemoved, e.realizedGain])).toEqual([
      [20, 200, 100],
      [5, 0, 40],
      [3, 30, 20],
    ]);
    expect(r.positions).toEqual([]);
  });

  it("sells with nothing ever bought without a cost", () => {
    const r = fold({ kind: "sell", units: 5, amount: 40 }, { kind: "buy", units: 2, amount: -30 });
    expect(r.warnings.map((w) => w.detail)).toEqual(["sold 5 units but only 0 held"]);
    expect(r.realized[0]).toMatchObject({ costRemoved: 0, realizedGain: 40 });
    expect(r.positions).toEqual([{ ticker: A, units: 2, costBasis: 30, avgCost: 15 }]);
  });

  it("moves no units on a dividend or fee, even one that states them", () => {
    const r = fold(
      { kind: "dividend", amount: 5 },
      { kind: "buy", units: 2, amount: -30 },
      { kind: "dividend", units: 2, amount: 5 },
      { kind: "fee", units: 2, amount: -5 },
    );
    expect(r.positionTimeline.get(A)?.map((c) => [c.units, c.costBasis])).toEqual([
      [0, 0],
      [2, 30],
      [2, 30],
      [2, 30],
    ]);
  });

  it("counts a cost given later in full, and books a balance as neither income nor expense", () => {
    const r = fold(
      { kind: "opening", units: 10, amount: -500 },
      { kind: "snapshot", units: 10, pricePerUnit: 50, amount: -500 },
    );
    expect(last(r)?.netInvested).toBe(500);
    expect(r.income).toEqual([]);
    expect(r.expenses).toEqual([]);
  });

  it("keeps an unknown cost unknown when cash is added, until the cash balance is set", () => {
    const rows = [
      { kind: "opening", units: 10, amount: 0 },
      { kind: "deposit", units: 5, amount: -5 },
    ] as const;
    const r = fold(...rows);
    expect(r.positionsByBucket).toEqual([
      { bucketId: "", ticker: A, units: 15, costBasis: null, avgCost: null },
    ]);
    expect(last(r)?.costBasis).toBe(0);
    const set = fold(...rows, { kind: "cash_balance", units: 20, amount: 0 });
    expect(set.positions).toEqual([{ ticker: A, units: 20, costBasis: 20, avgCost: 1 }]);
    const costed = fold(...rows, { kind: "snapshot", units: 10, pricePerUnit: 50, amount: 0 });
    expect(last(costed)?.netInvested).toBe(500);
  });

  it("ignores a split with nothing held", () => {
    const r = fold({ kind: "split", units: 2, amount: 0 }, { kind: "buy", units: 2, amount: -30 });
    expect(r.positions).toEqual([{ ticker: A, units: 2, costBasis: 30, avgCost: 15 }]);
  });

  it("treats float dust after a full exit as zero, but keeps a small holding", () => {
    // 0.1 + 0.2 leaves 0.30000000000000004 units.
    const exit = fold(
      { kind: "buy", units: 0.1, amount: -1 },
      { kind: "buy", units: 0.2, amount: -2 },
      { kind: "sell", units: 0.3, amount: 5 },
    );
    expect(exit.positions).toEqual([]);
    expect(exit.warnings).toEqual([]);
    expect(exit.positionTimeline.get(A)?.at(-1)).toMatchObject({ units: 0, costBasis: 0 });
    // 0.8 − 0.1 leaves 0.7000000000000001, so the dust comes from the sells here.
    const other = fold(
      { kind: "buy", units: 0.8, amount: -8 },
      { kind: "sell", units: 0.1, amount: 1 },
      { kind: "sell", units: 0.7, amount: 7 },
      { kind: "buy", units: 1, amount: -20 },
    );
    expect(other.positions).toEqual([{ ticker: A, units: 1, costBasis: 20, avgCost: 20 }]);

    const small = fold({ kind: "buy", units: 0.0005, amount: -1 });
    expect(small.positions).toEqual([{ ticker: A, units: 0.0005, costBasis: 1, avgCost: 2000 }]);
  });

  it.each([undefined, null, 0, -30, Number.NaN, Number.POSITIVE_INFINITY])(
    "values cash at face when its rate is %s",
    (fxToThb) => {
      const r = fold({ kind: "deposit", units: 10, amount: -10, fxToThb });
      expect(r.positions).toEqual([{ ticker: A, units: 10, costBasis: 10, avgCost: 1 }]);
    },
  );

  it("flags withdrawing more cash than is held and books no gain", () => {
    const r = fold(
      { kind: "deposit", units: 10, amount: -10 },
      { kind: "withdraw", units: 15, amount: 15 },
    );
    expect(r.warnings).toEqual([
      {
        code: "oversell",
        ticker: A,
        tradeDate: "2024-01-02",
        detail: "sold 15 units but only 10 held",
      },
    ]);
    expect(r.positions).toEqual([]);
    expect(r.realized).toEqual([]);
  });

  it("lists positions by ticker, whatever order they were opened in", () => {
    const C = "EXAMPLE-FUND-C";
    for (const order of [
      [C, A, B],
      [B, C, A],
      [A, B, C],
    ]) {
      const r = fold(
        ...order.map((ticker) => ({ ticker, kind: "buy", units: 1, amount: -1 }) as const),
      );
      expect(r.positions.map((p) => p.ticker)).toEqual([A, B, C]);
    }
  });

  it("folds rows without a portfolio together with those of the unnamed one", () => {
    const r = fold(
      { kind: "buy", units: 1, amount: -1 },
      { bucketId: "", kind: "buy", units: 1, amount: -3 },
    );
    expect(r.positionsByBucket).toEqual([
      { bucketId: "", ticker: A, units: 2, costBasis: 4, avgCost: 2 },
    ]);
  });

  it("folds spellings of one ticker into one position", () => {
    const r = fold(
      { ticker: "example-fund-a", kind: "buy", units: 1, amount: -1 },
      { ticker: A, kind: "buy", units: 1, amount: -3 },
    );
    expect(r.positions).toEqual([{ ticker: A, units: 2, costBasis: 4, avgCost: 2 }]);
  });
});

describe("reduceLots — FIFO lots", () => {
  it("is not the default method", () => {
    expect(reduceLots([]).method).toBe("average");
  });

  it("sells through several lots, oldest first, and starts over after an exit", () => {
    const r = reduceLots(
      daily(
        { kind: "buy", units: 2, amount: -20 },
        { kind: "buy", units: 3, amount: -60 },
        { kind: "buy", units: 5, amount: -150 },
        { kind: "sell", units: 6, amount: 240 },
        { kind: "sell", units: 4, amount: 160 },
        { kind: "buy", units: 1, amount: -50 },
      ),
      "fifo",
    );
    // 2 @ 10 + 3 @ 20 + 1 @ 30, then the 4 left @ 30.
    expect(r.realized.map((e) => e.costRemoved)).toEqual([110, 120]);
    expect(r.positionTimeline.get(A)?.map((c) => [c.units, c.costBasis])).toEqual([
      [2, 20],
      [5, 80],
      [10, 230],
      [4, 120],
      [0, 0],
      [1, 50],
    ]);
    expect(r.basisTimeline.map((p) => p.costBasis)).toEqual([20, 80, 230, 120, 0, 50]);
  });
});

describe("compareTxns", () => {
  const order = (a: Partial<LedgerTxn>, b: Partial<LedgerTxn>) => {
    const [x, y] = [a, b].map((r) => tx({ kind: "buy", amount: 0, ...r }));
    return [Math.sign(compareTxns(x, y)), Math.sign(compareTxns(y, x))];
  };
  const early = "2024-05-01 08:00:00";
  const late = "2024-05-01 09:00:00";

  it("orders by trade date, then entry time, then id", () => {
    expect(
      order(
        { tradeDate: "2024-01-01", createdAt: late, id: 9 },
        { tradeDate: "2024-01-02", createdAt: early, id: 1 },
      ),
    ).toEqual([-1, 1]);
    expect(order({ createdAt: early, id: 9 }, { createdAt: late, id: 1 })).toEqual([-1, 1]);
    expect(order({ createdAt: early, id: 1 }, { createdAt: early, id: 9 })).toEqual([-1, 1]);
    expect(order({ createdAt: early, id: 1 }, { createdAt: early, id: 1 })).toEqual([0, 0]);
  });

  it("puts a row without an entry time or id first", () => {
    expect(order({ id: 9 }, { createdAt: early, id: 1 })).toEqual([-1, 1]);
    expect(order({}, { id: 1 })).toEqual([-1, 1]);
  });

  it("decides whether a same-day buy is averaged into a sell", () => {
    const buy = tx({ id: 1, kind: "buy", units: 1, amount: -10, tradeDate: "2024-01-01" });
    const more = tx({ id: 3, kind: "buy", units: 1, amount: -30, createdAt: early });
    const sell = tx({ id: 2, kind: "sell", units: 1, amount: 50, createdAt: late });
    const gain = (...rows: LedgerTxn[]) => reduceLots(rows).realizedTotal;
    expect(gain(sell, more, buy)).toBe(30);
    expect(gain(sell, { ...more, createdAt: late }, buy)).toBe(40);
  });
});

describe("foldTickerCase", () => {
  const row = (ticker: string, tradeDate: string) => ({ ticker, tradeDate });
  const names = (...rows: ReturnType<typeof row>[]) => foldTickerCase(rows).map((r) => r.ticker);

  it("uses the spelling of the latest trade date, in any row order", () => {
    const [jan, feb, mar] = [
      row("abc", "2024-01-01"),
      row("Abc", "2024-02-01"),
      row("ABC", "2024-03-01"),
    ];
    for (const rows of [
      [jan, feb, mar],
      [mar, feb, jan],
      [feb, mar, jan],
      [mar, jan, feb],
    ])
      expect(names(...rows)).toEqual(["ABC", "ABC", "ABC"]);
  });

  it("uses the last row's spelling on a same-date tie", () => {
    expect(names(row("ABC", "2024-01-01"), row("abc", "2024-01-01"))).toEqual(["abc", "abc"]);
    expect(names(row("abc", "2024-01-01"), row("ABC", "2024-01-01"))).toEqual(["ABC", "ABC"]);
  });

  it("ignores surrounding spaces and leaves other tickers and blanks alone", () => {
    expect(
      names(
        row(" abc ", "2024-01-01"),
        row("ABC", "2024-01-02"),
        row("xyz", "2024-01-03"),
        row("", "2024-01-04"),
      ),
    ).toEqual(["ABC", "ABC", "xyz", ""]);
    expect(names(row("abc", "2024-01-01"), row(" ABC ", "2024-01-02"))).toEqual([" ABC ", " ABC "]);
  });

  it("changes only the ticker, and returns unchanged rows as they are", () => {
    const rows = [
      { ...row("abc", "2024-01-01"), note: "kept" },
      { ...row("ABC", "2024-01-02"), note: "same" },
    ];
    const out = foldTickerCase(rows);
    expect(out[0]).toEqual({ ticker: "ABC", tradeDate: "2024-01-01", note: "kept" });
    expect(out[1]).toBe(rows[1]);
  });
});

describe("sumPositions", () => {
  const pos = (units: number, costBasis: number | null) => ({
    ticker: A,
    units,
    costBasis,
    avgCost: costBasis === null ? null : costBasis / units,
  });

  it("adds units and cost, and averages over the total", () => {
    expect(sumPositions([pos(1, 10), pos(3, 90)])).toEqual({
      ticker: A,
      units: 4,
      costBasis: 100,
      avgCost: 25,
    });
    expect(sumPositions([pos(0.5, 10)])).toEqual(pos(0.5, 10));
  });

  it("has no cost as soon as one part's is unknown", () => {
    const unknown = { ticker: A, units: 4, costBasis: null, avgCost: null };
    expect(sumPositions([pos(1, 10), pos(3, null)])).toEqual(unknown);
    expect(sumPositions([pos(3, null), pos(1, 10)])).toEqual(unknown);
  });

  it("is empty for no positions", () => {
    expect(sumPositions([])).toEqual({ ticker: "", units: 0, costBasis: 0, avgCost: null });
  });
});

describe("reduceLots — a cost given after buys onto an unknown one", () => {
  const open = [
    { kind: "opening", units: 100, amount: 0 },
    { kind: "buy", units: 50, amount: -500 },
  ] as const;
  const costed = (units: number, pricePerUnit = 10) =>
    ({ kind: "snapshot", units, pricePerUnit, amount: 0 }) as const;
  type Rows = Parameters<typeof daily>;
  const net = (method: CostBasisMethod, ...rows: Rows) =>
    reduceLots(daily(...rows), method).basisTimeline.map((p) => p.netInvested);

  describe.each(["average", "fifo"] as const)("%s", (method) => {
    it("counts the buy once", () => {
      const r = reduceLots(daily(...open, costed(150)), method);
      expect(r.basisTimeline.at(-1)).toMatchObject({ costBasis: 1500, netInvested: 1500 });
    });

    it.each<[string, Rows, number[]]>([
      [
        "a balance without a cost",
        [{ kind: "snapshot", units: 150, amount: 0 }, costed(150)],
        [500, 1500],
      ],
      [
        "a lower balance without a cost",
        [{ kind: "snapshot", units: 120, amount: 0 }, costed(120)],
        [500, 1200],
      ],
      [
        "several balances and buys",
        [
          { kind: "snapshot", units: 160, amount: 0 },
          { kind: "buy", units: 40, amount: -300 },
          { kind: "snapshot", units: 210, amount: 0 },
          costed(210),
          costed(220),
        ],
        [500, 800, 800, 2100, 2200],
      ],
      ["a zero balance", [{ kind: "snapshot", units: 0, amount: 0 }, costed(150)], [0, 1500]],
      ["a split", [{ kind: "split", units: 2, amount: 0 }, costed(300, 5)], [500, 1500]],
      [
        "a reinvested dividend",
        [{ kind: "reinvest", units: 10, amount: -100 }, costed(160)],
        [600, 1600],
      ],
      ["a full exit", [{ kind: "sell", units: 150, amount: 2000 }, costed(150)], [-1500, 0]],
      [
        "cash paid into an account",
        [{ ticker: B, kind: "deposit", units: 70, amount: -70 }, costed(150)],
        [500, 1500],
      ],
      [
        "cash added to the position",
        [{ kind: "deposit", units: 10, amount: -10 }, costed(160)],
        [500, 1600],
      ],
    ])("still does after %s", (_, rows, expected) => {
      expect(net(method, ...open, ...rows).slice(2)).toEqual(expected);
    });

    it("keeps each portfolio's count apart", () => {
      const p1 = [...open, costed(150)].map((t) => ({ ...t, bucketId: "p1" }));
      const p2 = [...open, costed(150, 20)].map((t) => ({ ...t, bucketId: "p2" }));
      const both = [p1[0], p2[0], p1[1], p2[1], p1[2], p2[2]];
      expect(net(method, ...both)).toEqual([0, 0, 500, 1000, 2000, 4500]);
    });
  });

  // The later cost covers only the units still held, so what the sold opening units
  // cost stays unknown and uncounted. Average sells a share of the buy; FIFO sells
  // opening units first.
  it("counts the part of the buy still held after a sell", () => {
    const rows = [...open, { kind: "sell", units: 30, amount: 400 }, costed(120)] as const;
    expect(net("average", ...rows)).toEqual([0, 500, 100, 900]);
    expect(net("fifo", ...rows)).toEqual([0, 500, 100, 800]);
  });
});

describe.each(["average", "fifo"] as const)("reduceLots — large positions (%s)", (method) => {
  const fold = (...rows: Parameters<typeof daily>) => reduceLots(daily(...rows), method);
  // Selling both buys leaves 1.9e-9 units of float rounding.
  const buys = [
    { kind: "buy", units: 2_121_232.93, amount: -2_000 },
    { kind: "buy", units: 6_267_540.36, amount: -6_000 },
  ] as const;
  const exit = { kind: "sell", units: 8_388_773.29, amount: 9_000 } as const;

  it("closes on a full withdrawal", () => {
    const r = fold(
      { kind: "deposit", units: 2_121_232.93, amount: -2_121_232.93 },
      { kind: "deposit", units: 6_267_540.36, amount: -6_267_540.36 },
      { kind: "withdraw", units: 8_388_773.29, amount: 8_388_773.29 },
    );
    expect(r.positions).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.positionTimeline.get(A)?.at(-1)).toMatchObject({ units: 0, costBasis: 0 });
  });

  it("closes when the last sale is a small one", () => {
    const r = fold(
      ...buys,
      { kind: "sell", units: 8_388_772.96, amount: 9_000 },
      { kind: "sell", units: 0.33, amount: 1 },
    );
    expect(r.positions).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("starts over after the exit, even from an unknown cost", () => {
    const again = { kind: "buy", units: 2, amount: -30 } as const;
    const fresh = [{ ticker: A, units: 2, costBasis: 30, avgCost: 15 }];
    expect(fold(...buys, exit, again).positions).toEqual(fresh);
    expect(fold({ ...buys[0], kind: "opening" }, buys[1], exit, again).positions).toEqual(fresh);
  });

  it("keeps a small real holding and flags a small real oversell", () => {
    const kept = fold(...buys, { ...exit, units: 8_388_773.2899 });
    expect(kept.positions).toHaveLength(1);
    expect(kept.positions[0].units).toBeCloseTo(0.0001, 7);
    const over = fold(...buys, { ...exit, units: 8_388_773.2901 });
    expect(over.warnings.map((w) => w.code)).toEqual(["oversell"]);
    expect(over.positions).toEqual([]);
  });

  it("measures a small position by its own size after an exit, a balance or a split", () => {
    const large = { kind: "buy", units: 1e10, amount: -5 } as const;
    const small = { units: 0.00002, amount: -5 } as const;
    const half = { kind: "sell", units: 0.00001, amount: 5 } as const;
    for (const rows of [
      [large, { ...large, kind: "sell" }, { ...small, kind: "buy" }, half],
      [large, { ...small, kind: "snapshot" }, half],
      [large, { kind: "split", units: 2e-15, amount: 0 }, half],
    ] as const)
      expect(fold(...rows).positions[0]?.units).toBeCloseTo(0.00001, 12);
  });

  it("keeps a position whose units are not known yet", () => {
    const r = fold(
      { kind: "buy", units: Number.POSITIVE_INFINITY, amount: -500 },
      { kind: "sell", units: 10, amount: 100 },
    );
    expect(r.positions.map((p) => p.units)).toEqual([Number.POSITIVE_INFINITY]);
  });
});
