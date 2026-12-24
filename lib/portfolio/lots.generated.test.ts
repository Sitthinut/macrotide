import { describe, expect, it } from "vitest";
import {
  type CostBasisMethod,
  type LedgerTxn,
  type LotEngineResult,
  reduceLots,
  type TxnKind,
} from "./lots";

// The engine's stated rules, checked on generated ledgers. The seed is fixed, so a
// failure repeats; its message names the ledger. Synthetic data only.

const SEED = 20240101;
const LEDGERS = 300;
const METHODS: CostBasisMethod[] = ["average", "fifo"];
const BUCKETS = ["p1", "p2", "p3"];
const FUNDS = ["GEN-FUND-A", "GEN-FUND-B"];
const CASH = "GEN-CASH";
const FUND_KINDS: TxnKind[] = [
  "buy",
  "buy",
  "buy",
  "reinvest",
  "sell",
  "sell",
  "sell",
  "split",
  "opening",
  "snapshot",
  "dividend",
  "fee",
];
const CASH_KINDS: TxnKind[] = ["deposit", "deposit", "withdraw", "withdraw", "cash_balance"];

/** mulberry32: a small seeded generator of numbers in [0, 1). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Few dates and entry times, so many rows tie on both and only the id orders them. */
function generate(rand: () => number): LedgerTxn[] {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const upTo = (max: number, decimals: number) => Number((rand() * max).toFixed(decimals));
  // Small whole numbers often sell out exactly; the rest look like real fund units.
  const someUnits = () => (rand() < 0.6 ? 1 + Math.floor(rand() * 5) : upTo(500, 4));

  return Array.from({ length: 5 + Math.floor(rand() * 35) }, (_, i) => {
    const isCash = rand() < 0.2;
    const kind = pick(isCash ? CASH_KINDS : FUND_KINDS);
    const balance = kind === "opening" || kind === "snapshot" || kind === "cash_balance";
    const cashIn = kind === "sell" || kind === "dividend" || kind === "withdraw";
    let units: number | null = kind === "split" ? pick([0.5, 2, 3, 1.5]) : someUnits();
    if (kind === "dividend" || kind === "fee") units = null;
    else if (rand() < 0.06) units = pick([0, null, -2]);
    const thb = upTo(5000, 2);
    return {
      id: i + 1,
      bucketId: pick(BUCKETS),
      ticker: isCash ? CASH : pick(FUNDS),
      kind,
      tradeDate: `2024-01-${String(1 + Math.floor(rand() * 9)).padStart(2, "0")}`,
      createdAt: `2024-02-01 0${Math.floor(rand() * 3)}:00:00`,
      units,
      pricePerUnit: balance && rand() < 0.6 ? upTo(50, 4) : null,
      amount: kind === "split" || balance ? 0 : cashIn ? thb : -thb,
      fxToThb: isCash ? pick([1, 30, 33.5]) : 1,
    };
  });
}

function shuffle<T>(rows: readonly T[], rand: () => number): T[] {
  const out = [...rows];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const rand = random(SEED);
const ledgers = Array.from({ length: LEDGERS }, () => generate(rand));

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const byId = (r: LotEngineResult) => [...r.realized].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
const asText = (xs: readonly object[]) => xs.map((x) => JSON.stringify(x)).sort();
/** The state at the end of `date`: the last point on or before it. */
const endOf = <T extends { date: string }>(points: readonly T[] | undefined, date: string) =>
  points?.filter((p) => p.date <= date).at(-1);

describe.each(METHODS)("reduceLots — generated ledgers (%s)", (method) => {
  it("reaches the cases the rules are about", () => {
    const results = ledgers.map((l) => reduceLots(l, method));
    const count = (has: (r: LotEngineResult) => boolean) => results.filter(has).length;
    expect(count((r) => r.warnings.some((w) => w.code === "oversell"))).toBeGreaterThan(50);
    expect(count((r) => r.positions.some((p) => p.costBasis === null))).toBeGreaterThan(50);
    expect(count((r) => r.realized.length > 0)).toBeGreaterThan(50);
    expect(
      count((r) => [...r.positionTimeline.values()].some((t) => t.some((c) => c.units === 0))),
    ).toBeGreaterThan(50);
  });

  it("never holds negative units or cost, after any event", () => {
    ledgers.forEach((ledger, i) => {
      // Alone, so one portfolio's units can't hide another's shortfall.
      for (const b of BUCKETS) {
        const r = reduceLots(
          ledger.filter((t) => t.bucketId === b),
          method,
        );
        for (const c of [...r.positionTimeline.values()].flat()) {
          expect(c.units, `ledger ${i}, ${b}, ${c.date}`).toBeGreaterThanOrEqual(0);
          // Average cost subtracts, so its cost can end a rounding error under zero.
          expect(c.costBasis ?? 0, `ledger ${i}, ${b}, ${c.date}`).toBeGreaterThan(-1e-6);
        }
        for (const p of r.positions) expect(p.units, `ledger ${i}, ${b}`).toBeGreaterThan(0);
      }
    });
  });

  // Holds because every row has its own (tradeDate, createdAt, id), as stored rows do.
  // Rows that tie on all three fold in the order given.
  it("gives the same result for the same rows in any order", () => {
    const order = random(SEED + 1);
    ledgers.forEach((ledger, i) => {
      const expected = reduceLots(ledger, method);
      for (const rows of [[...ledger].reverse(), shuffle(ledger, order), shuffle(ledger, order)])
        expect(reduceLots(rows, method), `ledger ${i}`).toEqual(expected);
    });
  });

  // Without sales, everything invested is in the cost of what is held.
  it("has invested the cost of what is held once every cost is given", () => {
    ledgers.forEach((ledger, i) => {
      const rows = ledger.filter((t) => t.ticker !== CASH && t.kind !== "sell");
      const costed = reduceLots(rows, method).positionsByBucket.map((p, n) => ({
        id: 1000 + n,
        bucketId: p.bucketId,
        ticker: p.ticker,
        kind: "snapshot" as const,
        tradeDate: "2024-03-01",
        units: p.units,
        pricePerUnit: 7,
        amount: 0,
      }));
      const end = reduceLots([...rows, ...costed], method).basisTimeline.at(-1);
      expect(end?.netInvested ?? 0, `ledger ${i}`).toBeCloseTo(end?.costBasis ?? 0, 6);
    });
  });

  // An unknown cost in one portfolio makes the ticker's summed cost unknown, while the
  // cost-basis timeline still counts the known part.
  it("folds several portfolios to the sum of folding each alone", () => {
    ledgers.forEach((ledger, i) => {
      const at = `ledger ${i}`;
      const all = reduceLots(ledger, method);
      const alone = BUCKETS.map((b) =>
        reduceLots(
          ledger.filter((t) => t.bucketId === b),
          method,
        ),
      );
      const close = (a: number | undefined, b: number, what: string) =>
        expect(a ?? 0, `${at}, ${what}`).toBeCloseTo(b, 6);

      expect(asText(all.positionsByBucket), at).toEqual(
        asText(alone.flatMap((r) => r.positionsByBucket)),
      );
      expect(byId(all), at).toEqual(
        alone.flatMap((r) => r.realized).sort((a, b) => (a.id ?? 0) - (b.id ?? 0)),
      );
      for (const k of ["income", "expenses", "warnings"] as const)
        expect(asText(all[k]), `${at}, ${k}`).toEqual(asText(alone.flatMap((r): object[] => r[k])));
      for (const k of ["realizedTotal", "incomeTotal", "expenseTotal"] as const)
        close(all[k], sum(alone.map((r) => r[k])), k);

      for (const date of new Set(ledger.map((t) => t.tradeDate))) {
        for (const k of ["costBasis", "netInvested"] as const)
          close(
            endOf(all.basisTimeline, date)?.[k],
            sum(alone.map((r) => endOf(r.basisTimeline, date)?.[k] ?? 0)),
            `${date} ${k}`,
          );
        for (const ticker of [...FUNDS, CASH]) {
          const whole = endOf(all.positionTimeline.get(ticker), date);
          const parts = alone.flatMap((r) => endOf(r.positionTimeline.get(ticker), date) ?? []);
          const what = `${date} ${ticker}`;
          close(whole?.units, sum(parts.map((p) => p.units)), what);
          expect(whole?.costBasis === null, `${at}, ${what}`).toBe(
            parts.some((p) => p.costBasis === null),
          );
          if (whole?.costBasis !== null)
            close(whole?.costBasis, sum(parts.map((p) => p.costBasis ?? 0)), what);
        }
      }

      for (const p of all.positions) {
        const parts = alone.flatMap((r) => r.positions).filter((x) => x.ticker === p.ticker);
        close(p.units, sum(parts.map((x) => x.units)), p.ticker);
      }
    });
  });

  it("closes a position of any size when everything is sold", () => {
    const rand = random(SEED + 2);
    for (let run = 0; run < 300; run++) {
      const largest = 10 ** (3 + (run % 7));
      const rows: LedgerTxn[] = [];
      let held = 0; // in ten-thousandths of a unit, so it stays exact
      const trade = (kind: "buy" | "sell", n: number) => {
        held += kind === "buy" ? n : -n;
        const id = rows.length;
        rows.push({
          id,
          ticker: "GEN-FUND-A",
          kind,
          tradeDate: "2024-01-01",
          units: n / 1e4,
          amount: 1,
        });
      };
      for (let i = 0; i < 40; i++) {
        if (held > 1 && rand() < 0.4) trade("sell", 1 + Math.floor(rand() * (held - 1)));
        else trade("buy", 1 + Math.floor(rand() * largest * 1e4));
      }
      trade("sell", held);
      const r = reduceLots(rows, method);
      expect(r.positions, `run ${run}`).toEqual([]);
      expect(r.warnings, `run ${run}`).toEqual([]);
    }
  });
});
