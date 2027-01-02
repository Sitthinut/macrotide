// Tool-result shaping — compact, model-legible views of the heavy reads. A tool's
// full `execute` return is what an agent gets with detail='full'; `toModelOutput`
// exposes a SEPARATE compact view, the default. read_portfolio /
// read_performance / find_funds / find_cheaper_alternatives return large
// structured objects (allocation + drift + concentration + headline, or a
// many-field fund list); the model only needs the few figures the answer turns
// on. These pure functions produce that lean view — keeping the headline facts
// (largest holding, drift direction, blended fee, the benchmark gap, each fund's
// TER) and dropping JSON scaffolding, redundant labels, and fields no answer
// uses (HHI, tone, project ids).
//
// Why it matters: fewer tool tokens leave an agent more room for its own work.
// Anthropic's own concise-vs-detailed example cut a tool result ~66%.
//
// These are PURE (no server-only, no DB).

import { accountChecksLine, type PortfolioCheck } from "../portfolio/account-check";
import type { RuleState } from "../portfolio/evaluate-rules";
import { noCostNote } from "../portfolio/return-view";
import { UNREADABLE_TARGET } from "../portfolio/target-rules";

const num = (
  n: number | null | undefined,
  opts: { pct?: boolean; sign?: boolean } = {},
): string => {
  if (n == null) return "n/a";
  const s = opts.sign && n >= 0 ? "+" : "";
  return `${s}${n}${opts.pct ? "%" : ""}`;
};

// ─── read_portfolio ─────────────────────────────────────────────────────────

/**
 * Compact per-portfolio (per-bucket) summary in the aggregate readout's
 * `byBucket` list — the few figures a "review all my portfolios" answer turns
 * on, each scored against that portfolio's OWN target model. `irrPct` is the
 * money-weighted (annualized) return; null with `irrUnavailable` saying why.
 * `noCostFunds` are the funds it leaves out, absent when there are none.
 */
export interface BucketSummary {
  bucketId: string;
  name: string;
  typeLabel: string | null;
  /** What the app shows as the balance, `recentSales` included. */
  totalValue: number;
  /** Sale money in no holding yet. Absent when there is none. */
  recentSales?: number;
  /** Share of what all portfolios hold, without `recentSales`. */
  pctOfTotal: number;
  targetModel: string | null;
  /** Absent for a target that is a list of funds. */
  targetKind?: "rules" | "unreadable";
  /** How a target made of rules stands, in one line. */
  rules?: string;
  topClass: { label: string; pct: number } | null;
  trackingGapPp: number | null;
  blendedTer: number | null;
  unknownFees?: UnknownFees;
  topHolding: { ticker: string; pct: number } | null;
  cashPct: number;
  /** Present when the whole portfolio is "No target": its own target is ignored. */
  noTarget?: true;
  withoutTarget?: SetAside;
  reservedCash?: SetAside;
  realized: number | null;
  irrPct: number | null;
  irrUnavailable: string | null;
  noCostFunds?: string[];
}

/** Holdings with no published fee, and how much of the fund money the blended fee covers. */
export interface UnknownFees {
  holdings: number;
  coveredPct: number;
}

/** Money outside the target: its value in baht and its share of the portfolio(s) read. */
export interface SetAside {
  value: number;
  pct: number;
}

/** One cash account and what the user says it is for. */
export interface CashAccount {
  account: string;
  portfolio: string;
  /** In baht. */
  value: number;
  /** investable: counts toward the return and the target. reserved: set aside. */
  role: "investable" | "reserved";
  /** The user's words for it, e.g. "Emergency fund". */
  label: string | null;
  /** The part set aside, in baht, when a reserved account isn't set aside whole. */
  reservedPart?: number;
}

/** A holding under a code more than one fund has carried: which fund it is, and
 * whether a row of it needs the operator to pick or re-pick its fund. */
export interface SharedCodeFund {
  ticker: string;
  fund: string;
  status: "closed" | "live";
  check: boolean;
}

/** "Codes more than one fund has used: K-X is Closed (Name); K-X is Live (Name, a row
 * needs its fund picked in History)." */
export function sharedCodesLine(list: readonly SharedCodeFund[] | undefined): string | null {
  if (!list?.length) return null;
  const items = list.map(
    (s) =>
      `${s.ticker} is ${s.status === "closed" ? "Closed" : "Live"} (${s.fund}${
        s.check ? ", a row needs its fund picked in History" : ""
      })`,
  );
  return `Codes more than one fund has used, each fund its own holding: ${items.join("; ")}.`;
}

/** A target made of rules, each with where it is now and its limits. */
export interface RulesCheck {
  headline: string;
  /** inside only when every rule could be worked out and is inside its limits. */
  state: RuleState;
  /** What the overall mix and a part's limits are a share of, in baht. */
  base: number;
  rules: {
    id: string;
    name: string;
    state: RuleState;
    now: string;
    limits: string;
    why: string | null;
    groups?: {
      id: string;
      name: string;
      now: number | null;
      target: number;
      holdings: { code: string; value: number; foundByIndex: boolean }[];
    }[];
  }[];
  /** Holdings the user has to say something about before every rule can be checked. */
  toSort: {
    code: string;
    bucketId?: string;
    name: string;
    value: number;
    needs: string;
    suggestedGroup?: { id: string; part: string; group: string };
  }[];
  /** Holdings with no price or exchange rate. */
  unpriced: string[];
}

export interface PortfolioOutput {
  /** Holdings under a code more than one fund has carried, named by fund. */
  sharedCodes?: SharedCodeFund[];
  hasHoldings: boolean;
  /** What the app shows as the balance, `recentSales` included. */
  totalValue: number;
  /** Sale money in no holding yet, which no share below counts. Absent when there is none. */
  recentSales?: number;
  baseCurrency: string;
  targetModel: string | null;
  /** Absent for a target that is a list of funds, which `drift` measures. */
  targetKind?: "rules" | "unreadable";
  /** Present for a target made of rules. `drift` is then empty, which says nothing. */
  rulesCheck?: RulesCheck;
  byClass: { label: string; pct: number }[];
  byRegion: { label: string; pct: number }[];
  drift: {
    ticker: string | null;
    label: string;
    current: number;
    target: number;
    drift: number;
    /** Held only as a no-target holding: the gap is real, but buying it is not a suggestion. */
    noTarget?: true;
  }[];
  trackingGapPp: number | null;
  /**
   * Money the user marked "No target", and what it is. Drift is
   * measured without it. Absent when nothing is marked.
   */
  withoutTarget?: SetAside & { items: string[] };
  /**
   * Cash set aside for a purpose, also out of drift and `cashPct`. Reserved cash inside
   * a no-target portfolio counts as no-target money only. Absent when nothing is reserved.
   */
  reservedCash?: SetAside;
  /** Every cash account with its role and label. Absent when there is none. */
  cashAccounts?: CashAccount[];
  /** When each portfolio, and each holding and cash account in it, last matched the
   * broker or bank. */
  accountChecks?: PortfolioCheck[];
  /** Everything read is no-target money or reserved cash, so drift can't be scored. */
  nothingToScore?: true;
  blendedTer: number | null;
  unknownFees?: UnknownFees;
  targetTer: number | null;
  concentration: {
    top: { ticker: string; label: string; pct: number } | null;
    top3Pct: number;
    hhi: number;
    holdingCount: number;
    status?: string;
    reason?: string;
    lookThrough?: {
      topName: { label: string; atLeastPct: number; fundCount: number } | null;
      redundantPairs: { a: string; b: string }[];
      equityCoverage: number;
    } | null;
  };
  /** Investable cash, as a share of everything that isn't reserved. */
  cashPct: number;
  // Lifetime ledger analytics — mirrors the History screen's KPI cards so a
  // spoken answer matches what the user sees. null only when there are no
  // holdings. `irrPct` is the money-weighted (annualized) return in percent;
  // when it can't be computed `irrUnavailable` says why (and irrPct is null).
  // `noCostFunds`: codes of the funds it leaves out because their cost was never given.
  ledger: {
    invested: number;
    realized: number;
    income: number;
    irrPct: number | null;
    irrUnavailable: string | null;
    noCostFunds?: string[];
  } | null;
  // Holdings priced from the user's own last-entered price (quote_source
  // "manual"), not a live feed — the model must flag these as user-supplied.
  customHoldings: { ticker: string; label: string; pct: number }[];
  // Present only when read_portfolio was called with a `ticker` — that one
  // fund's ledger analytics (same figures, scoped to its events).
  position: {
    ticker: string;
    invested: number;
    realized: number;
    income: number;
    irrPct: number | null;
    irrUnavailable: string | null;
    noCostFunds?: string[];
    marketValue: number | null;
    units: number;
  } | null;
  headline: { tone: string; title: string; body: string };
  // Per-portfolio breakdown — present on the aggregate readout when the user has
  // more than one portfolio. Each entry is scored against its own target.
  byBucket?: BucketSummary[];
  // Present when read_portfolio was scoped to a single portfolio by name/id —
  // the readout above is just that one portfolio.
  scope?: { bucketId: string; name: string; typeLabel: string | null };
  message: string;
}

export function portfolioModelText(o: PortfolioOutput): string {
  if (!o.hasHoldings) return o.message;
  const top = o.concentration.top;
  // A scoped readout names the one portfolio; the aggregate stays "Portfolio".
  const head = o.scope ? `"${o.scope.name}" portfolio` : "Portfolio";
  return [
    `${head} ฿${o.totalValue.toLocaleString()} (${o.baseCurrency})${withSales(o)}; target model: ${o.targetModel ?? "none set"}.`,
    o.recentSales ? `${saleMoneyPlace(!!o.scope)} Every share below is of the rest.` : null,
    `By class: ${o.byClass.map((c) => `${c.label} ${c.pct}%`).join(", ")}.`,
    `By region: ${o.byRegion.map((c) => `${c.label} ${c.pct}%`).join(", ")}.`,
    driftLine(o),
    setAsideLines(o),
    cashAccountsLine(o.cashAccounts),
    accountChecksLine(o.accountChecks),
    `Blended fee ${feeText(o)}${o.targetTer != null ? ` (target ${o.targetTer}%)` : ""}.`,
    `Concentration: ${top ? `largest ${top.ticker} ${top.pct}%` : "n/a"}, top-3 ${o.concentration.top3Pct}%, ${o.concentration.holdingCount} holdings; ${cashText(o)}.`,
    concentrationLine(o.concentration),
    ledgerLine(o.ledger),
    customLine(o.customHoldings),
    positionLine(o.position),
    byBucketLines(o.byBucket, o.recentSales),
    sharedCodesLine(o.sharedCodes),
    `${o.headline.title} — ${o.headline.body}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** "0.5%", with what it leaves out, or why there is no figure. Never 0% for unknown. */
function feeText(o: { blendedTer: number | null; unknownFees?: UnknownFees }): string {
  const missing = o.unknownFees;
  if (o.blendedTer == null) return missing ? "not published" : "none (no funds)";
  if (!missing) return `${o.blendedTer}%`;
  return `${o.blendedTer}% on the ${missing.coveredPct}% of fund money with a published fee (${missing.holdings} holding${missing.holdings === 1 ? "" : "s"}: fee not published)`;
}

/**
 * Per-sleeve drift and the tracking gap, naming the target they're measured
 * against. The whole book is scored against the plan's target, a scoped readout
 * against that portfolio's own.
 */
function driftLine(o: PortfolioOutput): string {
  if (o.rulesCheck) return rulesLines(o, o.rulesCheck);
  if (o.targetKind === "unreadable") return `Target: not measured. ${UNREADABLE_TARGET}`;
  if (o.nothingToScore) {
    return 'Drift: not measured, everything here is marked "no target" or is reserved cash.';
  }
  if (!o.targetModel) {
    return o.scope
      ? "Drift: not measured, this portfolio has no target of its own. A target in the plan is measured on the whole book, not on one portfolio."
      : "Drift: not measured, no target is set in the plan.";
  }
  const sleeves =
    o.drift
      .filter((d) => Math.abs(d.drift) >= 0.1)
      .map(
        (d) =>
          `${d.ticker ?? d.label} ${num(d.drift, { sign: true })}pp${d.noTarget ? " (held with no target, not to buy)" : ""}`,
      )
      .join(", ") || "all sleeves on target";
  const against = `${o.scope ? "this portfolio's" : "the plan's"} target (${o.targetModel})`;
  const gap =
    o.trackingGapPp != null
      ? `; ${o.scope ? "" : "whole-portfolio "}tracking gap ${o.trackingGapPp}pp`
      : "";
  const base =
    o.withoutTarget || o.reservedCash ? " (measured without the no-target and reserved money)" : "";
  return `Drift vs ${against}${base}: ${sleeves}${gap}.`;
}

const STATE_TEXT: Record<RuleState, string> = {
  inside: "inside",
  outside: "OUTSIDE",
  unknown: "not known yet",
};

/** A target made of rules, one line a rule. It has no drift, so it is never "on target". */
function rulesLines(o: PortfolioOutput, c: RulesCheck): string {
  const lines = [
    `${o.scope ? "This portfolio's" : "The plan's"} target (${o.targetModel}) is made of rules, not a list of funds, so there is no drift figure. ${c.headline}.`,
    ...c.rules.map(
      (r) =>
        `- ${r.name}: ${r.now} now. ${r.limits}. ${STATE_TEXT[r.state]}${r.why ? ` (${r.why.replace(/\.$/, "")})` : ""}.`,
    ),
  ];
  if (c.toSort.length > 0) {
    const items = c.toSort.map(
      (t) =>
        `${t.code} ${baht(t.value)} (${t.needs}${t.suggestedGroup ? `, maybe ${t.suggestedGroup.part} / ${t.suggestedGroup.group}` : ""})`,
    );
    lines.push(`Holdings to sort, for the user to decide: ${items.join("; ")}.`);
  }
  if (c.unpriced.length > 0) lines.push(`No price yet: ${c.unpriced.join(", ")}.`);
  return lines.join("\n");
}

/** What is marked "No target" and what is reserved, as two figures, with what not to suggest. */
function setAsideLines(o: PortfolioOutput): string | null {
  const lines: string[] = [];
  if (o.withoutTarget) {
    lines.push(
      `Marked "no target": ฿${o.withoutTarget.value.toLocaleString()} (${o.withoutTarget.pct}% of ${shareOf(o)}): ${o.withoutTarget.items.join(", ")}. ${o.targetKind === "rules" ? "It is in no group, and counts toward the stocks share only where the target says how" : "The user keeps this outside the target"}; don't suggest buying or selling it.`,
    );
  }
  if (o.reservedCash) {
    lines.push(
      `Reserved cash: ฿${o.reservedCash.value.toLocaleString()} (${o.reservedCash.pct}% of ${shareOf(o)}). Set aside for a purpose; don't suggest investing it.`,
    );
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

/** 'Cash accounts: Savings in "Core" ฿1,000, reserved ("Emergency fund"); …' */
function cashAccountsLine(accounts: CashAccount[] | undefined): string | null {
  if (!accounts?.length) return null;
  const items = accounts.map((a) => {
    const part = a.reservedPart === undefined ? "" : ` ฿${a.reservedPart.toLocaleString()} of it`;
    return `${a.account} in "${a.portfolio}" ฿${a.value.toLocaleString()}, ${a.role}${part}${a.label ? ` ("${a.label}")` : ""}`;
  });
  return `Cash accounts: ${items.join("; ")}.`;
}

/** The cash share, named for what it measures once some cash is out of it. */
const cashText = (o: {
  cashPct: number;
  reservedCash?: SetAside;
  withoutTarget?: SetAside;
}): string =>
  o.reservedCash
    ? `investable cash ${o.cashPct}% of the money outside reserves`
    : `${o.withoutTarget ? "investable cash" : "cash"} ${o.cashPct}%`;

/**
 * The per-portfolio breakdown for a "review all my portfolios" turn — one tight
 * line per portfolio so the model can compare them and spot the laggard without
 * a separate tool call each. Money-weighted return leads (it's what "low return"
 * questions turn on); drift/fee follow. Omitted when there's a single portfolio.
 */
function byBucketLines(rows: BucketSummary[] | undefined, recentSales?: number): string | null {
  if (!rows || rows.length === 0) return null;
  const lines = rows.map((b) => {
    const ret =
      b.irrPct != null
        ? `${num(b.irrPct, { pct: true, sign: true })} money-weighted${leftOut(b.noCostFunds)}`
        : "return n/a";
    const cls = b.topClass ? `${b.topClass.label} ${b.topClass.pct}%` : "no allocation";
    const gap = b.noTarget
      ? ', marked "no target"'
      : !b.targetModel
        ? ", no target of its own"
        : b.targetKind
          ? `, ${b.targetModel} target: ${b.rules ?? "can't be read by this version"}`
          : b.trackingGapPp != null
            ? `, gap ${b.trackingGapPp}pp vs its ${b.targetModel} target`
            : "";
    const aside = [
      b.withoutTarget && !b.noTarget ? `, marked "no target" ${b.withoutTarget.pct}%` : "",
      b.reservedCash ? `, reserved cash ${b.reservedCash.pct}%` : "",
    ].join("");
    return `- ${b.name}${b.typeLabel ? ` (${b.typeLabel})` : ""}: ฿${b.totalValue.toLocaleString()}${withSales(b)} (${b.pctOfTotal}% of ${recentSales ? "what is held" : "total"}), ${ret}; ${cls}${gap}, fee ${feeText(b)}, ${cashText(b)}${aside}.`;
  });
  const sales = rows.reduce((s, b) => s + (b.recentSales ?? 0), 0);
  const inTwo = Math.round(sales - (recentSales ?? 0));
  // Each row is rounded to the satang, so a smaller gap is only that.
  if (inTwo > 0)
    lines.push(
      `${baht(inTwo)} of sale money has arrived in another portfolio: it is in both lines, and once in the total.`,
    );
  return `Per-portfolio breakdown:\n${lines.join("\n")}`;
}

const baht = (n: number) => `฿${n.toLocaleString()}`;
/** ", including ฿12,000 from recent sales", or nothing. */
const withSales = (o: { recentSales?: number }): string =>
  o.recentSales ? `, including ${baht(o.recentSales)} from recent sales` : "";
/** Where sale money is. One portfolio can't see that another has already taken it in. */
export const saleMoneyPlace = (oneOfMany: boolean): string =>
  oneOfMany
    ? "That sale money is in no fund or cash account of this portfolio, but may already be in another: read all portfolios before recording it anywhere."
    : "That sale money is in no fund or cash account yet.";
/** What every share is of: the sale money in the total is in no holding. */
const shareOf = (o: { recentSales?: number }): string =>
  o.recentSales ? "what is held" : "the total";
const bahtSigned = (n: number) => `${n < 0 ? "−" : "+"}฿${Math.abs(n).toLocaleString()}`;
/** The screen's note on funds with no cost, with their codes: " (leaves out 1 fund …)". */
const leftOut = (funds: string[] | undefined): string => {
  if (!funds?.length) return "";
  const note = noCostNote(funds.length);
  return ` (${note[0].toLowerCase()}${note.slice(1)}: ${funds.join(", ")})`;
};
const mwReturn = (l: {
  irrPct: number | null;
  irrUnavailable: string | null;
  noCostFunds?: string[];
}) =>
  l.irrPct != null
    ? `money-weighted return ${num(l.irrPct, { pct: true, sign: true })}${leftOut(l.noCostFunds)}`
    : `money-weighted return n/a (${l.irrUnavailable ?? "unavailable"})`;

/** Lifetime ledger figures (invested / realized / income / money-weighted return). */
function ledgerLine(l: PortfolioOutput["ledger"]): string | null {
  if (!l) return null;
  return `Lifetime ledger: invested ${baht(l.invested)} (cost basis), realized ${bahtSigned(l.realized)}, income ${baht(l.income)}, ${mwReturn(l)}.`;
}

/**
 * Self-priced (custom) holdings — valued from the user's last-entered price, not
 * a live feed. Stated tersely; the system prompt carries the full caveat.
 */
function customLine(custom: PortfolioOutput["customHoldings"]): string | null {
  if (!custom.length) return null;
  const list = custom.map((c) => `${c.ticker} ${c.pct}%`).join(", ");
  return `Self-priced (custom) holdings (user-set price, not a live feed): ${list}.`;
}

/** Per-fund ledger analytics, present only when a `ticker` was requested. */
function positionLine(p: PortfolioOutput["position"]): string | null {
  if (!p) return null;
  const value = p.marketValue == null ? "value unpriced" : `value ${baht(p.marketValue)}`;
  return `Fund ${p.ticker}: invested ${baht(p.invested)}, realized ${bahtSigned(p.realized)}, income ${baht(p.income)}, ${mwReturn(p)}; ${value} (${p.units} units).`;
}

/** Underlying-exposure look-through line for the model — omitted when absent. */
function concentrationLine(c: PortfolioOutput["concentration"]): string | null {
  const lt = c.lookThrough;
  if (!c.reason && !lt) return null;
  const parts: string[] = [];
  if (c.status && c.reason) parts.push(`Diversification (${c.status}): ${c.reason}`);
  if (lt) {
    if (lt.topName) {
      parts.push(
        `look-through: ≥${lt.topName.atLeastPct}% in ${lt.topName.label} across ${lt.topName.fundCount} fund(s)`,
      );
    }
    if (lt.redundantPairs.length) {
      parts.push(`redundant: ${lt.redundantPairs.map((p) => `${p.a}≈${p.b}`).join(", ")}`);
    }
    parts.push(`equity look-through coverage ~${Math.round(lt.equityCoverage * 100)}%`);
  }
  return parts.join("; ") || null;
}

// ─── read_performance ───────────────────────────────────────────────────────
export type PerformanceOutput =
  | { hasData: false; range: string; message: string; scope?: { name: string } | null }
  | {
      hasData: true;
      range: string;
      startDate: string;
      endDate: string;
      /** Total value, reserved cash and money added included. */
      startValue: number;
      endValue: number;
      /** Net money added (negative: taken out) between them, reserved cash aside. */
      moneyAdded: number;
      /** Time-weighted, reserved cash left out. */
      periodReturnPct: number | null;
      benchmarks: { label: string; returnPct: number | null; beating: boolean | null }[];
      // Present when the return was scoped to a single portfolio by name/id.
      scope?: { bucketId: string; name: string } | null;
      /** Holdings in scope under a code more than one fund has carried. */
      sharedCodes?: SharedCodeFund[];
      /** Reserved cash this return leaves out, in baht; absent when there was none. */
      reservedCashLeftOut?: { startValue: number; endValue: number };
      /** Codes of the funds held in this range with no cost on record; absent when none. */
      noCostFunds?: string[];
      message: string;
    };

export function performanceModelText(o: PerformanceOutput): string {
  if (!o.hasData) return o.message;
  const benches = o.benchmarks
    .map((b) => {
      const dir = b.beating == null ? "" : b.beating ? " (beating)" : " (trailing)";
      return `${b.label} ${num(b.returnPct, { pct: true, sign: true })}${dir}`;
    })
    .join(", ");
  const head = o.scope ? `"${o.scope.name}" portfolio` : "Portfolio";
  return [
    `${head} ${num(o.periodReturnPct, { pct: true, sign: true })} over ${o.range} (${o.startDate}→${o.endDate}), time-weighted: money added or taken out isn't counted as gain or loss. Benchmarks: ${benches}.`,
    `Value ${baht(o.startValue)} at the start, ${baht(o.endValue)} at the end; ${
      o.moneyAdded === 0
        ? "no money added or taken out"
        : `${baht(Math.abs(o.moneyAdded))} ${o.moneyAdded > 0 ? "added" : "taken out"} in between`
    }.`,
    o.reservedCashLeftOut
      ? `Reserved cash is left out of the return and the money added (${baht(o.reservedCashLeftOut.startValue)} at the start, ${baht(o.reservedCashLeftOut.endValue)} at the end), and is in both values.`
      : null,
    o.noCostFunds
      ? o.noCostFunds.length === 1
        ? `1 fund has no cost on record (${o.noCostFunds[0]}). This return counts it from its value on the day it was recorded; the money-weighted return in read_portfolio leaves it out.`
        : `${o.noCostFunds.length} funds have no cost on record (${o.noCostFunds.join(", ")}). This return counts each from its value on the day it was recorded; the money-weighted return in read_portfolio leaves them out.`
      : null,
    sharedCodesLine(o.sharedCodes),
  ]
    .filter(Boolean)
    .join("\n");
}

// ─── find_funds ─────────────────────────────────────────────────────────────

/** Closes every list of share classes: the data never says a class is open to this user. */
export const CLASS_ACCESS_NOTE =
  "Each code is one share class with its own fee. Which channel sells it and who may buy it " +
  "is for the fund company's page to settle; check there before buying or switching.";

/** The parts of a yearly cost a line needs; fund-facts.ts `AllInCost` has them all. */
export interface ClassCost {
  totalPct: number | null;
  status: "complete" | "own-fee-unknown" | "master-fee-unknown" | "held-funds-fees-unknown";
  masterFee: { symbol: string; feePct: number } | null;
  ownFeeAsOf: string | null;
  stale: boolean;
}

/** What a class costs beyond its own fee, or that it isn't known. Null adds nothing. */
export function allInText(c: ClassCost | undefined): string | null {
  if (!c || c.status === "own-fee-unknown") return null;
  const parts: string[] = [];
  if (c.status === "master-fee-unknown")
    parts.push("plus its master fund's fee, not known, so no all-in cost");
  else if (c.status === "held-funds-fees-unknown")
    parts.push("plus the fees of any funds it holds, not known, so no all-in cost");
  else if (c.masterFee)
    parts.push(
      `${pct(c.totalPct)} all-in with the master's ${pct(c.masterFee.feePct)} (${c.masterFee.symbol})`,
    );
  if (c.stale)
    parts.push(
      c.ownFeeAsOf ? `out of date: fee as of ${c.ownFeeAsOf}` : "the date of its fee isn't known",
    );
  return parts.length > 0 ? parts.join(", ") : null;
}

/** "0.41%": two decimals, or as many as a very small fee needs. */
export const pct = (n: number | null): string =>
  n == null ? "n/a" : `${n !== 0 && Math.abs(n) < 0.01 ? n : Math.round(n * 100) / 100}%`;

/** The facts that differ between the share classes of one fund. */
export interface ClassRow {
  abbr: string;
  terLabel: string;
  allInCost?: ClassCost;
  taxIncentiveType: string | null;
  distributionPolicy?: string | null;
  /** Who the class is for, when the data says it isn't the general public. */
  availability?: string | null;
  /** The SEC's Thai class label, where it adds a channel or an audience. */
  classNote?: string | null;
}

export interface FundsOutput {
  count: number;
  funds: (ClassRow & {
    isIndex: boolean;
    /** The exact index it tracks, when known. */
    tracks?: string | null;
    investRegion: string | null;
    /** 'full' | 'partial' | 'discretionary' | 'none' | 'per-class' | 'unknown'; null = domestic. */
    fxHedging?: string | null;
    isFeederFund: boolean;
    otherClasses?: ClassRow[];
  })[];
  cheapestAbbr?: string | null;
  cheapestAllInAbbr?: string | null;
  /** How the list is ordered — relevance when a text query was used. */
  ordering?: string;
  /** Says that the region filter left out funds with a 'mixed' mandate. */
  regionNote?: string | null;
  /** Says which results have no all-in cost that can be compared. */
  costNote?: string | null;
  /** Says that no fee includes what hedging costs, when one of them hedges. */
  hedgingNote?: string | null;
  /** Names the variants of the asked-for index that were left out. */
  variantNote?: string | null;
  message: string;
}

/** How a fund's stated currency-hedging policy reads; it is the fund's rule, not today's hedge. */
export const FX_HEDGING_LABEL: Record<string, string> = {
  full: "currency: fully or almost fully hedged",
  partial: "currency: partly hedged",
  discretionary: "currency: hedged at the manager's discretion",
  none: "currency: not hedged",
  "per-class": "currency: hedging differs by share class, see the factsheet",
  unknown: "currency: hedging unknown",
};
/** What no fee figure shows: hedging is paid for (or earned on) inside a fund's return. */
export const HEDGING_COST_NOTE =
  "Hedging isn't in any cost here, all-in cost included: what it costs or earns shows up only in " +
  "the fund's return, and changes with the gap between foreign and Thai interest rates. Don't call " +
  "a hedged fund cheaper to own than an unhedged one on fees alone.";

/** The note, when at least one of these funds hedges; null when none is known to. */
export const hedgingCostNote = (policies: readonly (string | null | undefined)[]): string | null =>
  policies.some((p) => p != null && p !== "none" && p !== "unknown") ? HEDGING_COST_NOTE : null;

const fxTag = (fxHedging: string | null | undefined) =>
  fxHedging ? (FX_HEDGING_LABEL[fxHedging] ?? FX_HEDGING_LABEL.unknown) : null;

/** Sibling classes named per fund in the model's view; the rest are counted. */
const MAX_SIBLINGS = 4;

const classTags = (c: ClassRow) => [
  c.taxIncentiveType,
  // Accumulating is the norm, so only the exception is worth the tokens.
  c.distributionPolicy === "dividend" ? "dividend" : null,
];
const classCaveats = (c: ClassRow) => [c.availability, c.classNote];
const inParens = (tags: (string | null | undefined)[]) => {
  const kept = tags.filter(Boolean).join(", ");
  return kept ? ` (${kept})` : "";
};

function siblingsLine(others: ClassRow[] | undefined): string {
  if (!others?.length) return "";
  const named = others
    .slice(0, MAX_SIBLINGS)
    .map((c) => `${c.abbr}: ${c.terLabel}${inParens([...classTags(c), ...classCaveats(c)])}`);
  const more = others.length - named.length;
  return `\n  same fund: ${named.join("; ")}${more > 0 ? `; +${more} more` : ""}`;
}

/** "0.38% p.a., 0.41% all-in with the master's 0.03% (IVV)" */
const ownAndAllIn = (c: ClassRow) =>
  [c.terLabel, allInText(c.allInCost)].filter(Boolean).join(", ");

function fundLine(f: FundsOutput["funds"][number]): string {
  const tags = [
    f.tracks ? `tracks ${f.tracks}` : f.isIndex ? "index" : null,
    ...classTags(f),
    f.investRegion,
    fxTag(f.fxHedging),
    f.isFeederFund ? "feeder" : null,
    ...classCaveats(f),
  ];
  return `- ${f.abbr}: ${ownAndAllIn(f)}${inParens(tags)}${siblingsLine(f.otherClasses)}`;
}

export function fundsModelText(o: FundsOutput): string {
  if (!o.count) return o.message;
  const head = `${o.count} fund(s), ${o.ordering ?? "cheapest first"}${
    o.cheapestAbbr
      ? ` (lowest own fee: ${o.cheapestAbbr}${o.cheapestAllInAbbr ? `; lowest known all-in cost: ${o.cheapestAllInAbbr}` : ""})`
      : ""
  }:`;
  const lines = [head, ...o.funds.map(fundLine)];
  for (const note of [o.costNote, o.hedgingNote, o.regionNote, o.variantNote])
    if (note) lines.push(note);
  return [...lines, CLASS_ACCESS_NOTE].join("\n");
}

// ─── find_cheaper_alternatives ──────────────────────────────────────────────
export interface CheaperOutput {
  count: number;
  alternatives: (ClassRow & {
    isIndex: boolean;
    investRegion: string | null;
    /** 'full' | 'partial' | 'discretionary' | 'none' | 'per-class' | 'unknown'; null = domestic. */
    fxHedging?: string | null;
    /** Another class of the fund the user already holds. */
    sameFund?: boolean;
    /** Why it is comparable, in words. */
    comparableBecause?: string;
    /** False when only the own fee is known to be lower. */
    cheaperInTotal?: boolean;
    hedgingDiffers?: boolean;
  })[];
  referenceAbbr?: string;
  referenceTerLabel?: string;
  /** Set when the input named a fund with several classes and one stood in for it. */
  referenceNote?: string | null;
  /** Says that no fee includes what hedging costs, when one of them hedges. */
  hedgingNote?: string | null;
  message: string;
}

export function cheaperModelText(o: CheaperOutput): string {
  if (!o.count) return o.message;
  const lines = o.alternatives.map((f) => {
    const tags = [
      f.comparableBecause ?? (f.sameFund ? "same fund, another class" : null),
      f.cheaperInTotal === false ? "only its own fee is known to be lower" : null,
      f.isIndex ? "index" : null,
      ...classTags(f),
      f.investRegion,
      fxTag(f.fxHedging),
      f.hedgingDiffers ? "hedged differently from the held fund" : null,
      ...classCaveats(f),
    ];
    return `- ${f.abbr}: ${ownAndAllIn(f)}${inParens(tags)}`;
  });
  const held = `${o.referenceAbbr ?? "the held fund"}${o.referenceTerLabel ? ` (${o.referenceTerLabel})` : ""}`;
  const sure = o.alternatives.filter((f) => f.cheaperInTotal !== false).length;
  const order =
    sure === o.alternatives.length
      ? "cheapest first"
      : sure === 0
        ? "by own fee; none is known to cost less in total"
        : `the first ${sure} known to cost less in total, the rest only by own fee`;
  return [
    `Cheaper than ${held} (${o.count}, ${order}):`,
    ...lines,
    ...(o.referenceNote ? [o.referenceNote] : []),
    ...(o.hedgingNote ? [o.hedgingNote] : []),
    CLASS_ACCESS_NOTE,
  ].join("\n");
}

// ─── find_us_securities ─────────────────────────────────────────────────────
export interface UsSecuritiesOutput {
  count: number;
  securities: {
    symbol: string;
    name: string;
    type: string;
    exchange: string | null;
    expenseRatioPct: number | null;
  }[];
  message: string;
}

export function usSecuritiesModelText(o: UsSecuritiesOutput): string {
  if (o.securities.length === 0) return o.message;
  const lines = o.securities.map((s) => {
    const fee =
      s.type !== "etf"
        ? null
        : s.expenseRatioPct == null
          ? "expense ratio not on file"
          : `expense ratio ${pct(s.expenseRatioPct)} p.a.`;
    return `- ${s.symbol}: ${s.name}${inParens([s.type === "etf" ? "ETF" : s.type, s.exchange, fee])}`;
  });
  return [o.message, ...lines].join("\n");
}

/**
 * Keyed shapers so callers (the real tools, the eval) attach the same view by
 * name. Each takes a tool's `execute` output and returns the compact model text.
 */
export const shapeForModel = {
  portfolio: portfolioModelText,
  performance: performanceModelText,
  funds: fundsModelText,
  cheaper: cheaperModelText,
  usSecurities: usSecuritiesModelText,
} as const;
