// Works out a target made of rules: where each rule is now, and whether it is inside its
// limits. Pure and DB-free; the screens, the health checks and the connected apps all read it.
//
// What is not known is never filled in. A holding with no price could be worth anything, and
// one that isn't sorted could belong to any part, so each share is worked out as the span it
// could be in. A rule is inside or outside only when the whole span is; otherwise it is
// unknown. Each share is worked out on its own, so a rule can read as unknown where every
// possible outcome happens to break it; it never reads as inside or outside wrongly.

import { classifyBenchmarkString } from "@/lib/market/fund-facets";
import { positionRef, tickerKey } from "@/lib/market/sources";
import { sameIndex } from "@/lib/market/tracked-index";
import type { Holding } from "@/lib/static/types";
import {
  type FundRef,
  groupTracks,
  type RulePart,
  refFor,
  refMatches,
  type TargetRules,
} from "./target-rules";
import { DUST, holdingParts } from "./target-scope";

export type RuleHolding = Pick<Holding, "ticker" | "name" | "class" | "value"> &
  Partial<
    Pick<
      Holding,
      | "bucketId"
      | "quoteSource"
      | "positionKey"
      | "ledgerTicker"
      | "catalogProjId"
      | "noTargetBy"
      | "reservedValue"
      | "reservedShare"
      | "valueMissing"
      | "indexFacts"
    >
  >;

export type RuleState = "inside" | "outside" | "unknown";
/** Why a rule is unknown: holdings to sort, holdings without a value, or nothing held to measure. */
export type UnknownWhy = "sort" | "price" | "empty";

/** A share in %, as the span it is certain to be in. */
export interface Span {
  low: number;
  high: number;
}

export interface GroupResult extends Span {
  id: string;
  name: string;
  /** Exact share of the part in %, or null while it isn't certain. */
  now: number | null;
  target: number;
  min: number;
  max: number;
  /** Baht known to be in it. */
  value: number;
}

interface HeldShare {
  code: string;
  name: string;
  value: number;
  pct: number;
}

/** How many funds or accounts keep a rule from being exact, by what each one lacks. */
export interface WaitsFor {
  group: number;
  stocks: number;
  price: number;
  fx: number;
}

interface RuleBase extends Span {
  id: string;
  /** What the rule is about: "Stocks", or the part's name. */
  name: string;
  state: RuleState;
  why: UnknownWhy[];
  /** What makes it a range; null when it is exact, or there is nothing to measure. */
  waits: WaitsFor | null;
  /** In %, or baht for the reserve. Null while it isn't certain. */
  now: number | null;
  min: number | null;
  max: number | null;
  /** Baht the rule measures, and what it is a share of (null for the reserve). */
  value: number;
  base: number | null;
}

export type RuleResult =
  | (RuleBase & { kind: "mix"; target: number })
  | (RuleBase & { kind: "split"; partId: string; groups: GroupResult[] })
  | (RuleBase & { kind: "share"; partId: string })
  /** `largest` is the biggest holding; `over` are those past the limit. */
  | (RuleBase & { kind: "holding"; partId: string; largest: HeldShare | null; over: HeldShare[] })
  | (RuleBase & { kind: "reserve" });

export interface Suggestion {
  groupId: string;
  partName: string;
  groupName: string;
  /** What the suggestion rests on. */
  because: "index" | "region";
  index?: string;
}

/** One fund or account the user has to say something about, over all its portfolios. */
export interface ToSort {
  ref: FundRef;
  code: string;
  name: string;
  value: number;
  /** It matches no group, or more than one (then `candidates` are those groups). */
  needsGroup: boolean;
  candidates: string[] | null;
  /** Its class doesn't say how much of it is stocks. */
  needsStocks: boolean;
  suggestion: Suggestion | null;
}

export interface Assigned {
  groupId: string;
  code: string;
  name: string;
  value: number;
  /** Named by the user, or found because it tracks the group's index. */
  by: "fund" | "index";
}

export interface RulesResult {
  rules: RuleResult[];
  /** "inside" only when every rule could be worked out and is inside its limits. */
  state: RuleState;
  toSort: ToSort[];
  /** Holdings with no price or exchange rate that a rule needs. */
  unpriced: { code: string; name: string; missing: "price" | "fx" }[];
  assigned: Assigned[];
  /** What the overall mix and the parts' limits are a share of, in baht. */
  base: number;
}

/** Float noise must not push a share over a limit it sits on. */
const EPS = 1e-9;

/** Money in a calculation. A null value is a missing price: anything from nothing up. */
interface Item {
  value: number | null;
  /** The least and most of it that belongs to what is being measured, 0 to 1. */
  low: number;
  high: number;
}

/** The span of a share whose base is all of `items`; null when there is nothing to divide by. */
function shareSpan(items: readonly Item[]): Span | null {
  let base = 0;
  let low = 0;
  let high = 0;
  const open: Item[] = [];
  for (const i of items) {
    if (i.value == null) {
      open.push(i);
      continue;
    }
    base += i.value;
    low += i.value * i.low;
    high += i.value * i.high;
  }
  const known = base > 0;
  if (!known && open.length === 0) return null;
  const lows = open.map((i) => i.low * 100);
  const highs = open.map((i) => i.high * 100);
  return {
    low: Math.min(...lows, ...(known ? [(low / base) * 100] : [])),
    high: Math.max(...highs, ...(known ? [(high / base) * 100] : [])),
  };
}

function stateOf(s: Span, min: number | null, max: number | null): RuleState {
  const lo = min ?? Number.NEGATIVE_INFINITY;
  const hi = max ?? Number.POSITIVE_INFINITY;
  if (s.low >= lo - EPS && s.high <= hi + EPS) return "inside";
  if (s.high < lo - EPS || s.low > hi + EPS) return "outside";
  return "unknown";
}

const certain = (s: Span) => (s.high - s.low <= EPS ? s.low : null);

/** One fund's identity, as `oncePerFund` has it: a cash account stays its portfolio's own. */
const fundKey = (h: RuleHolding) =>
  [h.quoteSource, h.quoteSource === "cash" ? h.bucketId : "", tickerKey(positionRef(h))].join("\n");

/** Stands for "not in a group" among the groups an unsorted holding may be in. */
const NO_GROUP = "";

/** One holding's money, split into what the rules may measure. */
interface Money {
  h: RuleHolding;
  /** In the base: counted money, or no-target money with a stocks share of its own. */
  value: number | null;
  /** Counts toward the target, so it can be in a part. */
  counted: boolean;
  /** Share in stocks, 0 to 1; null when the user has to say. */
  stocks: number | null;
  /** Groups it may be in, {@link NO_GROUP} included: one when sorted, none when it is not in a group. */
  groups: string[];
  by: "fund" | "index" | null;
  needsGroup: boolean;
  candidates: string[] | null;
}

function stocksOf(h: RuleHolding): number | null {
  if (h.class === "equity") return 1;
  return h.class === "bond" || h.class === "cash" ? 0 : null;
}

export function evaluateRules(target: TargetRules, holdings: readonly RuleHolding[]): RulesResult {
  const allGroups = target.parts.flatMap((p) => p.groups);
  const noTargetShare = (h: RuleHolding) =>
    target.countAs.find(
      (c) =>
        c.portfolioId != null &&
        c.portfolioId === h.bucketId &&
        // The portfolio's own mark covers everything in it, whatever a holding also says.
        (h.noTargetBy === "portfolio" ? !c.fund : !!c.fund && refMatches(c.fund, h)),
    );

  const money: Money[] = [];
  for (const h of holdings) {
    const { reserved } = holdingParts({ ...h, noTargetBy: null });
    const rest = h.value - reserved;
    // All of it reserved, or worth nothing: there is no share of it to count.
    if (h.valueMissing ? (h.reservedShare ?? 0) >= 1 : Math.abs(rest) < DUST) continue;
    const value = h.valueMissing ? null : rest;
    const base = { h, value, groups: [], by: null, needsGroup: false, candidates: null };
    if (h.noTargetBy) {
      const own = noTargetShare(h);
      if (own) money.push({ ...base, counted: false, stocks: own.stocks / 100 });
      continue;
    }
    const own = target.countAs.find((c) => !c.portfolioId && c.fund && refMatches(c.fund, h));
    const stocks = own && h.class !== "cash" ? own.stocks / 100 : stocksOf(h);
    const named = allGroups.filter((g) => g.funds.some((f) => refMatches(f, h)));
    const matches =
      named.length > 0 || target.outside.some((f) => refMatches(f, h))
        ? named
        : allGroups.filter((g) => groupTracks(g, h.indexFacts?.tracks));
    money.push({
      ...base,
      counted: true,
      stocks,
      groups: matches.map((g) => g.id),
      by: matches.length === 1 ? (named.length > 0 ? "fund" : "index") : null,
      needsGroup: matches.length > 1,
      candidates: matches.length > 1 ? matches.map((g) => g.id) : null,
    });
  }

  // Bonds and cash are steady money wherever they are, so they only have to be sorted once
  // some part holds that kind: it could then hold this one too.
  const inParts = new Set(money.filter((m) => m.groups.length === 1).map((m) => m.h.class));
  for (const m of money) {
    if (!m.counted || m.groups.length > 0 || target.parts.length === 0) continue;
    if (target.outside.some((f) => refMatches(f, m.h))) continue;
    if ((m.h.class === "bond" || m.h.class === "cash") && !inParts.has(m.h.class)) continue;
    m.needsGroup = true;
    m.groups = [...allGroups.map((g) => g.id), NO_GROUP];
  }

  const rules: RuleResult[] = [];
  const base = money.reduce((s, m) => s + (m.value ?? 0), 0);
  const unclear = (
    span: Span | null,
    relevant: readonly Money[],
    sorted: (m: Money) => boolean,
  ) => {
    if (!span) return ["empty" as const];
    const why: UnknownWhy[] = [];
    if (relevant.some((m) => !sorted(m))) why.push("sort");
    if (relevant.some((m) => m.value == null)) why.push("price");
    return why;
  };
  /** Distinct holdings that keep a figure from being exact, by what each one lacks. */
  const waitsFor = (
    relevant: readonly Money[],
    lack: "group" | "stocks",
    has: (m: Money) => boolean,
  ) => {
    const keys = (ms: readonly Money[]) => new Set(ms.map((m) => fundKey(m.h))).size;
    const out: WaitsFor = { group: 0, stocks: 0, price: 0, fx: 0 };
    out[lack] = keys(relevant.filter((m) => !has(m)));
    out.price = keys(relevant.filter((m) => m.h.valueMissing === "price"));
    out.fx = keys(relevant.filter((m) => m.h.valueMissing === "fx"));
    return out;
  };
  const rule = (
    span: Span | null,
    min: number | undefined,
    max: number | undefined,
    relevant: readonly Money[],
    sorted: (m: Money) => boolean,
    lack: "group" | "stocks" = "group",
  ) => {
    const state = span ? stateOf(span, min ?? null, max ?? null) : "unknown";
    return {
      state,
      why: state === "unknown" ? unclear(span, relevant, sorted) : [],
      waits: span && certain(span) == null ? waitsFor(relevant, lack, sorted) : null,
      now: span ? certain(span) : null,
      low: span?.low ?? 0,
      high: span?.high ?? 0,
      min: min ?? null,
      max: max ?? null,
    };
  };

  if (target.mix) {
    const { stocks, min, max } = target.mix;
    const span = shareSpan(
      money.map((m) => ({ value: m.value, low: m.stocks ?? 0, high: m.stocks ?? 1 })),
    );
    rules.push({
      id: "mix",
      kind: "mix",
      name: "Stocks",
      target: stocks,
      value: money.reduce((s, m) => s + (m.value ?? 0) * (m.stocks ?? 0), 0),
      base,
      ...rule(span, min, max, money, (m) => m.stocks != null, "stocks"),
    });
  }

  for (const part of target.parts) rules.push(...partRules(part));

  function partRules(p: RulePart): RuleResult[] {
    const out: RuleResult[] = [];
    const own = new Set(p.groups.map((g) => g.id));
    const mayBeIn = money.filter((m) => m.groups.some((g) => own.has(g)));
    const isIn = (m: Money) => m.groups.every((g) => own.has(g));
    const sure = mayBeIn.filter(isIn);
    const sorted = (m: Money) => m.groups.length === 1;
    const value = sure.reduce((s, m) => s + (m.value ?? 0), 0);
    const common = { partId: p.id, name: p.name, value };

    if (p.groups.length > 1) {
      const band = p.band ?? 0;
      const groups = p.groups.map((g): GroupResult & { empty: boolean } => {
        const isHere = (m: Money) => m.groups.length === 1 && m.groups[0] === g.id;
        // Money that might be elsewhere is left out of each end in the way that moves it most.
        const at = (end: "low" | "high") =>
          shareSpan(
            mayBeIn.flatMap((m) => {
              if (sorted(m)) return [{ value: m.value, low: +isHere(m), high: +isHere(m) }];
              const here = m.groups.includes(g.id);
              const away = m.groups.some((x) => own.has(x) && x !== g.id);
              if (end === "low") return away ? [{ value: m.value, low: 0, high: 0 }] : [];
              return here ? [{ value: m.value, low: 1, high: 1 }] : [];
            }),
          );
        const low = at("low");
        const high = at("high");
        const span = { low: low?.low ?? 0, high: high?.high ?? 100 };
        return {
          id: g.id,
          name: g.name,
          ...span,
          now: certain(span),
          target: g.pct,
          min: Math.max(0, g.pct - band),
          max: Math.min(100, g.pct + band),
          value: sure.filter(isHere).reduce((s, m) => s + (m.value ?? 0), 0),
          empty: low == null && high == null,
        };
      });
      const empty = groups.every((g) => g.empty);
      const states = groups.map((g) => stateOf(g, g.min, g.max));
      const state: RuleState = empty
        ? "unknown"
        : states.includes("outside")
          ? "outside"
          : states.includes("unknown")
            ? "unknown"
            : "inside";
      out.push({
        id: `${p.id}:split`,
        kind: "split",
        ...common,
        state,
        why:
          state === "unknown" ? unclear(empty ? null : { low: 0, high: 0 }, mayBeIn, sorted) : [],
        waits:
          !empty && groups.some((g) => g.now == null) ? waitsFor(mayBeIn, "group", sorted) : null,
        now: null,
        low: 0,
        high: 0,
        min: null,
        max: null,
        base: value,
        groups: groups.map(({ empty: _, ...g }) => g),
      });
    }

    if (p.min != null || p.max != null) {
      const span = shareSpan(
        money.map((m) => {
          const may = m.groups.some((g) => own.has(g));
          return { value: m.value, low: +(may && isIn(m)), high: +may };
        }),
      );
      out.push({
        id: `${p.id}:share`,
        kind: "share",
        ...common,
        base,
        ...rule(span, p.min, p.max, money, (m) => !m.groups.some((g) => own.has(g)) || isIn(m)),
      });
    }

    if (p.maxHolding != null) {
      const max = p.maxHolding;
      const byFund = new Map<string, Money[]>();
      // Cash waiting in the part is not a bet on one name, however much of it there is.
      const names = mayBeIn.filter((m) => m.h.class !== "cash");
      for (const m of names) {
        const list = byFund.get(fundKey(m.h));
        if (list) list.push(m);
        else byFund.set(fundKey(m.h), [m]);
      }
      const held = [...byFund.values()].map((parts) => {
        const mine = new Set(parts);
        const span = shareSpan(
          money.map((m) => ({
            value: m.value,
            low: +(mine.has(m) && isIn(m)),
            high: +mine.has(m),
          })),
        );
        const largest = parts.reduce((a, b) => ((b.value ?? 0) > (a.value ?? 0) ? b : a));
        const total = parts.reduce((s, m) => s + (m.value ?? 0), 0);
        return {
          span,
          sure: parts.every(isIn),
          share: {
            code: largest.h.ticker,
            name: largest.h.name || largest.h.ticker,
            value: total,
            // What it is at the least: with a price missing somewhere, that is all there is to say.
            pct: span?.low ?? 0,
          },
        };
      });
      const spans = held.flatMap((x) => (x.span ? [x.span] : []));
      const span =
        base > 0 || spans.length > 0
          ? {
              low: Math.max(0, ...spans.map((s) => s.low)),
              high: Math.max(0, ...spans.map((s) => s.high)),
            }
          : null;
      const known = held
        .filter((x) => x.sure && x.span)
        .sort((a, b) => b.share.value - a.share.value);
      out.push({
        id: `${p.id}:holding`,
        kind: "holding",
        ...common,
        value: known[0]?.share.value ?? 0,
        base,
        largest: known[0]?.share ?? null,
        over: known.filter((x) => (x.span?.low ?? 0) > max + EPS).map((x) => x.share),
        ...rule(span, undefined, max, money, (m) => !names.includes(m) || isIn(m)),
      });
    }
    return out;
  }

  if (target.reserve) {
    let value = 0;
    let missing = false;
    for (const h of holdings) {
      if (h.valueMissing) missing ||= (h.reservedShare ?? 0) > 0;
      // Cash marked reserved is reserved wherever it sits, a no-target portfolio included.
      else value += holdingParts({ ...h, noTargetBy: null }).reserved;
    }
    const unvalued = (why: "price" | "fx") =>
      new Set(
        holdings.filter((h) => h.valueMissing === why && (h.reservedShare ?? 0) > 0).map(fundKey),
      ).size;
    const { min } = target.reserve;
    // Float noise only, and never as much as a satang however large the reserve.
    const met = value >= min - Math.min(min * EPS, 0.005);
    const state = met ? "inside" : missing ? "unknown" : "outside";
    rules.push({
      id: "reserve",
      kind: "reserve",
      name: "Reserved cash",
      state,
      why: state === "unknown" ? ["price"] : [],
      waits: missing ? { group: 0, stocks: 0, price: unvalued("price"), fx: unvalued("fx") } : null,
      now: missing ? null : value,
      low: value,
      high: missing ? Number.POSITIVE_INFINITY : value,
      min,
      max: null,
      value,
      base: null,
    });
  }

  const needsStocks = (m: Money) => !!target.mix && m.stocks == null;
  const waiting = new Map<string, Money[]>();
  for (const m of money) {
    if (!m.needsGroup && !needsStocks(m)) continue;
    const list = waiting.get(fundKey(m.h));
    if (list) list.push(m);
    else waiting.set(fundKey(m.h), [m]);
  }
  const toSort = [...waiting.values()]
    .map((ms): ToSort => {
      const m = ms.find((x) => x.needsGroup) ?? ms[0];
      return {
        ref: refFor(m.h),
        code: m.h.ticker,
        name: m.h.name || m.h.ticker,
        value: ms.reduce((s, x) => s + x.h.value, 0),
        needsGroup: ms.some((x) => x.needsGroup),
        candidates: m.candidates,
        needsStocks: ms.some(needsStocks),
        suggestion: m.needsGroup ? suggestGroup(target, m.h, m.candidates) : null,
      };
    })
    .sort((a, b) => b.value - a.value);

  const states = rules.map((r) => r.state);
  return {
    rules,
    state: states.includes("outside")
      ? "outside"
      : states.length === 0 || states.includes("unknown")
        ? "unknown"
        : "inside",
    toSort,
    unpriced: holdings
      .filter(
        (h) =>
          h.valueMissing &&
          (money.some((m) => m.h === h) || (target.reserve && (h.reservedShare ?? 0) > 0)),
      )
      .map((h) => ({
        code: h.ticker,
        name: h.name || h.ticker,
        missing: h.valueMissing as "price" | "fx",
      })),
    assigned: assignedFunds(money),
    base,
  };
}

/** What each group holds, largest first, with a fund held in several portfolios as one line. */
function assignedFunds(money: readonly Money[]): Assigned[] {
  const lines = new Map<string, Assigned>();
  for (const m of money) {
    if (!m.by) continue;
    const line = lines.get(fundKey(m.h));
    if (line) line.value += m.value ?? 0;
    else
      lines.set(fundKey(m.h), {
        groupId: m.groups[0],
        code: m.h.ticker,
        name: m.h.name || m.h.ticker,
        value: m.value ?? 0,
        by: m.by,
      });
  }
  return [...lines.values()].sort((a, b) => b.value - a.value);
}

/**
 * The group a holding most likely belongs to, for the user to confirm: the one whose index the
 * fund is measured against, else the only one that invests in the same place.
 */
function suggestGroup(
  target: TargetRules,
  h: RuleHolding,
  candidates: readonly string[] | null,
): Suggestion | null {
  const facts = h.indexFacts;
  if (!facts) return null;
  const options = target.parts.flatMap((p) =>
    p.groups
      .filter((g) => !candidates || candidates.includes(g.id))
      .map((g) => ({ g, at: { groupId: g.id, partName: p.name, groupName: g.name } })),
  );
  const family = facts.family;
  const byIndex = options.filter(({ g }) => g.indexes.some((i) => sameIndex(i, family)));
  if (family && byIndex.length === 1) return { ...byIndex[0].at, because: "index", index: family };
  if (h.class !== "equity" || !facts.region) return null;
  const byRegion = options.filter(({ g }) =>
    g.indexes.some((i) => classifyBenchmarkString(i).region === facts.region),
  );
  return byRegion.length === 1 ? { ...byRegion[0].at, because: "region" } : null;
}
