// What the "How it counts" list shows: money a target made of rules counts as a stocks share
// the user gave, or leaves out. Pure.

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
