// How the Target card lays out a target made of rules: its rules under the part they belong to,
// and the money that counts toward the stocks share by the user's own estimate. Pure.

import type { GroupResult, RuleResult, RulesResult } from "@/lib/portfolio/evaluate-rules";
import { amountText, rangeText, ruleName } from "@/lib/portfolio/rules-text";
import {
  type CountAs,
  type FundRef,
  type RuleGroup,
  refFor,
  refMatches,
  type TargetRules,
} from "@/lib/portfolio/target-rules";
import type { Holding } from "@/lib/static/types";

/** One portfolio or holding with a say in how it counts toward the stocks share. */
export interface Counted {
  name: string;
  portfolioId?: string;
  fund?: FundRef;
  /** The share given; null when it is left out, or not said yet. */
  stocks: number | null;
  /** Marked "no target", so it may be left out. */
  marked: boolean;
}

/** Every one of them in `holdings`, each once; none without an overall mix to count in. */
export function countedLines(
  rules: TargetRules,
  holdings: readonly Holding[],
  names: { label: (code: string) => string; portfolioName: (id: string) => string },
): (Counted & { key: string })[] {
  if (!rules.mix) return [];
  const lines = new Map<string, Counted & { key: string }>();
  const add = (key: string, line: Counted) => {
    if (!lines.has(key)) lines.set(key, { key, ...line });
  };
  const share = (is: (c: CountAs) => boolean) => rules.countAs.find(is)?.stocks ?? null;
  for (const h of holdings) {
    const where = h.bucketId;
    if (h.noTargetBy === "portfolio" && where) {
      add(where, {
        name: names.portfolioName(where),
        portfolioId: where,
        stocks: share((c) => c.portfolioId === where && !c.fund),
        marked: true,
      });
    } else if (h.noTargetBy && where) {
      add(`${where}:${h.ticker}`, {
        name: names.label(h.ticker),
        portfolioId: where,
        fund: refFor(h),
        stocks: share((c) => c.portfolioId === where && !!c.fund && refMatches(c.fund, h)),
        marked: true,
      });
    } else if (h.class !== "cash") {
      const stocks = share((c) => !c.portfolioId && !!c.fund && refMatches(c.fund, h));
      if (stocks != null)
        add(JSON.stringify(refFor(h)), {
          name: names.label(h.ticker),
          fund: refFor(h),
          stocks,
          marked: false,
        });
    }
  }
  return [...lines.values()];
}

/** One row: a rule, or one group of a split. */
export interface RuleLine {
  key: string;
  name: string;
  r: RuleResult | GroupResult;
  off: boolean;
  /** The groups whose holdings it measures; null where naming them says nothing new. */
  groupIds: string[] | null;
  /** The exact target, in words, where there is one. */
  target: string | null;
}

export interface RuleSection {
  key: string;
  /** The part's name, or "Overall" for the rules about everything that counts. */
  heading: string;
  /** The split whose missing facts the heading explains. */
  split: RuleResult | null;
  lines: RuleLine[];
}

const pct = (n: number) => `${Number(n.toFixed(4))}%`;

/**
 * The rules by part, in the target's order. With several past their limits the headline only
 * counts them, so the parts they are in come first, and so do they within their part.
 */
export function ruleSections(rules: TargetRules, result: RulesResult): RuleSection[] {
  const overall: RuleSection = { key: "overall", heading: "Overall", split: null, lines: [] };
  const parts: RuleSection[] = [];
  for (const r of result.rules) {
    const off = r.state === "outside";
    if (r.kind === "mix" || r.kind === "reserve") {
      const target = r.kind === "mix" ? pct(r.target) : null;
      overall.lines.push({ key: r.id, name: r.name, r, off, groupIds: null, target });
      continue;
    }
    const key = `part:${r.partId}`;
    let s = parts.find((x) => x.key === key);
    if (!s) {
      s = { key, heading: r.name, split: null, lines: [] };
      parts.push(s);
    }
    if (r.kind === "split") {
      s.split = r;
      for (const g of r.groups)
        s.lines.push({
          key: g.id,
          name: g.name,
          r: g,
          off: g.low > g.max + 1e-9 || g.high < g.min - 1e-9,
          groupIds: [g.id],
          target: `${pct(g.target)} of ${r.name}`,
        });
    } else {
      const share = r.kind === "share";
      const ids = rules.parts.find((p) => p.id === r.partId)?.groups.map((g) => g.id) ?? [];
      s.lines.push({
        key: r.id,
        name: share ? "Total" : "Largest holding",
        r,
        off,
        groupIds: share ? ids : null,
        target: null,
      });
    }
  }
  // A heading over one row would say the same thing twice, so a part's only rule joins these.
  const sections = [overall];
  for (const s of parts) {
    const [only] = s.lines;
    if (s.lines.length === 1 && "kind" in only.r)
      overall.lines.push({ ...only, name: ruleName(only.r) });
    else sections.push(s);
  }
  if (overall.lines.length === 0) sections.shift();
  if (result.rules.filter((r) => r.state === "outside").length < 2) return sections;
  const first = <T>(list: T[], is: (x: T) => boolean) => [
    ...list.filter(is),
    ...list.filter((x) => !is(x)),
  ];
  return first(
    sections.map((s) => ({ ...s, lines: first(s.lines, (l) => l.off) })),
    (s) => s.lines.some((l) => l.off),
  );
}

/** One rule as written: its name, what it asks for, and what it takes. */
export interface OutlineRow {
  key: string;
  name: string;
  value: string;
  lines: string[];
}

export interface OutlineSection {
  key: string;
  heading: string;
  /** Lines with no name of their own. */
  lines?: string[];
  rows: OutlineRow[];
}

/** Limits in the Target card's words: "up to 85%". */
const limits = (min?: number | null, max?: number | null) =>
  rangeText(min, max).replace("at most", "up to");
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The rules themselves by part, for the page that shows a target without the holdings. */
export function rulesOutline(
  rules: TargetRules,
  names: { label: (code: string) => string; portfolioName: (id: string) => string | undefined },
): OutlineSection[] {
  const portfolio = (id: string) => names.portfolioName(id) ?? "a deleted portfolio";
  const fund = (f: FundRef) =>
    f.bucketId ? `${f.code} in ${portfolio(f.bucketId)}` : names.label(f.code);
  const takes = (g: RuleGroup) =>
    g.funds.length + g.indexes.length === 0
      ? ["Nothing in it yet"]
      : [
          ...(g.funds.length > 0 ? [g.funds.map(fund).join(", ")] : []),
          ...g.indexes.map((i) => `Any fund tracking ${i}`),
        ];
  const sections: OutlineSection[] = [];
  const add = (key: string, heading: string, rows: OutlineRow[], lines?: string[]) => {
    if (rows.length > 0 || lines?.length) sections.push({ key, heading, rows, lines });
  };
  const row = (key: string, name: string, value: string, lines: string[] = []) => ({
    key,
    name,
    value,
    lines,
  });

  const { mix, reserve } = rules;
  add("overall", "Overall", [
    ...(mix ? [row("mix", "Stocks", `${pct(mix.stocks)}, ${limits(mix.min, mix.max)}`)] : []),
    ...(reserve ? [row("reserve", "Reserved cash", `At least ${amountText(reserve.min)}`)] : []),
  ]);
  for (const p of rules.parts) {
    const split = p.groups.length > 1;
    const band = p.band ?? 0;
    const share = limits(p.min, p.max);
    add(`part:${p.id}`, p.name, [
      ...(split
        ? p.groups.map((g) => {
            const around = limits(Math.max(0, g.pct - band), Math.min(100, g.pct + band));
            return row(g.id, g.name, `${pct(g.pct)}, ${around}`, takes(g));
          })
        : []),
      ...(share ? [row("total", "Total", sentence(share))] : []),
      ...(p.maxHolding != null
        ? [row("largest", "Largest holding", sentence(limits(null, p.maxHolding)))]
        : []),
      ...(split
        ? []
        : takes(p.groups[0]).map((l, i) => row(`holds:${l}`, i === 0 ? "Holds" : "", l))),
    ]);
  }
  add(
    "estimates",
    "Your estimates",
    rules.countAs.map((c) => {
      const where = c.portfolioId ? portfolio(c.portfolioId) : "";
      // A cash account already says which portfolio it is in.
      const inside = where && !c.fund?.bucketId ? ` in ${where}` : "";
      const name = c.fund ? `${fund(c.fund)}${inside}` : where;
      return row(JSON.stringify([c.portfolioId, c.fund]), name, `${pct(c.stocks)} stocks`);
    }),
  );
  add(
    "outside",
    "Not in a group",
    [],
    rules.outside.length ? [rules.outside.map(fund).join(", ")] : [],
  );
  return sections;
}

/** What the rules cover in one line: "Stocks 80% · World · Themes". */
export function rulesGlance(rules: TargetRules): string {
  return [
    ...(rules.mix ? [`Stocks ${pct(rules.mix.stocks)}`] : []),
    ...rules.parts.map((p) => p.name),
    ...(rules.reserve ? ["Reserved cash"] : []),
  ].join(" · ");
}
