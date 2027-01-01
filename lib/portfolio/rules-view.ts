// How the Target card lays out a target made of rules: its rules under the part they belong to,
// and the "Counted as stocks" list of money that counts as a stocks share the user gave. Pure.

import type { GroupResult, RuleResult, RulesResult } from "@/lib/portfolio/evaluate-rules";
import { ruleName } from "@/lib/portfolio/rules-text";
import {
  type CountAs,
  type FundRef,
  refFor,
  refMatches,
  type TargetRules,
} from "@/lib/portfolio/target-rules";
import type { Holding } from "@/lib/static/types";

/** One portfolio or holding with a say in how it counts toward the stocks share. */
export interface Counted {
  name: string;
  /** What it is, in a few words. */
  detail?: string;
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
        detail: "Portfolio marked No target",
        portfolioId: where,
        stocks: share((c) => c.portfolioId === where && !c.fund),
        marked: true,
      });
    } else if (h.noTargetBy && where) {
      add(`${where}:${h.ticker}`, {
        name: names.label(h.ticker),
        detail: "Holding marked No target",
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
          detail: h.name && h.name !== h.ticker ? h.name : undefined,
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
      const target = r.kind === "mix" ? `Target ${pct(r.target)}` : null;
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
          target: `Target ${pct(g.target)} of ${r.name}`,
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
