// What the Portfolio screen measures its return on: pure, one place for the headline,
// the chart's two lines and the breakdown sheet, so they can't disagree.
//
// A return on money put in needs a cost. A fund whose cost was never given (a Balance
// with no average cost) is left out of it, value and flows both, and the screen says so
// beside the figure. The time-weighted return needs only market values, so it keeps
// every fund. The balance always shows everything.

import type { AggregatePortfolio, Portfolio, SeriesPoint } from "@/lib/static/types";
import {
  applyCashMode,
  balanceOf,
  type CashMode,
  cashInTransit,
  excludedCashCost,
  onlyExcludedCash,
  type ReturnView,
  returnValue,
  subtractByDate,
} from "./cash-mode";
import type { CostCoverage } from "./lots";
import { type HeroReturn, heroReturn } from "./returns-breakdown";

/** "Leaves out 1 fund with no cost". The same words on screen and for agents. */
export function noCostNote(count: number): string {
  return `Leaves out ${count} ${count === 1 ? "fund" : "funds"} with no cost`;
}

/** Shown in place of a return when every fund in view lacks a cost. */
export const ADD_COST_NOTE = "Add an average cost to see a return";

type ReturnInput = Pick<
  Portfolio | AggregatePortfolio,
  | "series"
  | "netInvested"
  | "netInvestedForReturn"
  | "cashDecomp"
  | "noCostValue"
  | "costCoverage"
  | "totalValue"
  | "initialInvestment"
  | "holdings"
>;

export interface PortfolioReturn {
  /** The balance: everything in view, `inTransit` included, in THB. */
  balance: number;
  /** Value and contribution lines for the Value chart and the headline. */
  money: ReturnView;
  /** Value and flow lines for the time-weighted return, with every fund in it. */
  timeWeighted: ReturnView;
  /** Today's value of what the headline measures, in THB, `inTransit` included. */
  value: number;
  /** Sale proceeds not yet put back to work, in THB: in the balance, but in no holding. */
  inTransit: number;
  /** Cost of the cash `value` leaves out, in THB (see `excludedCashCost`). */
  excludedCost: number;
  /** The headline return, or null when no fund in view has a known cost. */
  hero: HeroReturn | null;
  /** Codes of the funds left out because their cost was never given. */
  noCostFunds: string[];
  /** Nothing to measure: the Value chart shows the plain balance. */
  balanceOnly: boolean;
}

/** Coverage from the holdings alone, for when the value series hasn't loaded. */
function coverageOfHoldings(holdings: ReturnInput["holdings"]): CostCoverage {
  const funds = holdings.filter((h) => h.quoteSource !== "cash");
  return {
    noCostFunds: [...new Set(funds.filter((h) => h.costKnown === false).map((h) => h.ticker))],
    hasKnownCost: funds.some((h) => h.costKnown !== false),
  };
}

export function portfolioReturn(view: ReturnInput, mode: CashMode): PortfolioReturn {
  const { noCostFunds, hasKnownCost } = view.costCoverage ?? coverageOfHoldings(view.holdings);
  const nothingToMeasure = noCostFunds.length > 0 && !hasKnownCost;

  const withCost: SeriesPoint[] = subtractByDate(view.series, view.noCostValue ?? []);
  const money = applyCashMode(mode, withCost, view.netInvested, view.cashDecomp);
  const timeWeighted = applyCashMode(
    mode,
    view.series,
    view.netInvestedForReturn ?? view.netInvested,
    view.cashDecomp,
  );

  // From the holdings, not the series' last point, so it drops exactly what the
  // balance above it counted, at the same prices.
  const noCostValue = view.holdings.reduce((s, h) => (h.costKnown === false ? s + h.value : s), 0);
  const inTransit = cashInTransit(view.cashDecomp);
  const balance = balanceOf(view);
  const value = returnValue(mode, balance - noCostValue, view.cashDecomp);
  const excludedCost = excludedCashCost(mode, view.holdings, view.cashDecomp);

  return {
    balance,
    money,
    timeWeighted,
    value,
    inTransit,
    excludedCost,
    hero: nothingToMeasure
      ? null
      : heroReturn(
          value,
          money.netInvested.at(-1)?.v ?? null,
          view.initialInvestment - excludedCost,
        ),
    noCostFunds,
    balanceOnly: nothingToMeasure || onlyExcludedCash(view.series, money),
  };
}
