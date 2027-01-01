// The words for a target made of rules, shared by the screens, the health checks and the
// connected apps so they can't tell the same rule two ways. Pure.

import { fmtTHBClean } from "@/lib/format";
import type { GroupResult, RuleResult, RulesResult, ToSort } from "./evaluate-rules";
import type { FundRef, RuleGroup, TargetRules } from "./target-rules";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A share, with enough decimals that it never reads as equal to a limit it is past: 4.01%
 * against a 4% limit says "4.01%", not "4%".
 */
export function shareText(value: number, limits: readonly (number | null)[] = []): string {
  for (let dp = 1; dp <= 4; dp++) {
    const shown = Number(value.toFixed(dp));
    const misleads = limits.some(
      (l) => l != null && Math.abs(value - l) > 1e-9 && shown === Number(l.toFixed(dp)),
    );
    if (!misleads) return `${shown}%`;
  }
  const near = limits.find((l) => l != null && Math.abs(value - l) < 1e-3) ?? value;
  return `just ${value > near ? "over" : "under"} ${Number(near.toFixed(4))}%`;
}

/** Where a rule or group is now: a share, or the span it could be in. */
export function nowText(r: RuleResult | GroupResult): string {
  const limits = [r.min, r.max];
  if ("kind" in r && r.kind === "reserve")
    return r.now == null ? `At least ${bahtText(r.low, r.min ?? 0)}` : bahtText(r.now, r.min ?? 0);
  if (r.now != null) return shareText(r.now, limits);
  if ("kind" in r && r.why.includes("empty")) return "Nothing yet";
  if (r.low <= 0 && r.high >= 100) return "Not known yet";
  return `${shareText(r.low, limits)} to ${shareText(r.high, limits)}`;
}

// As many decimals as shareText goes to, so a limit never looks rounder than the share past it.
const pct = (n: number) => `${Number(n.toFixed(4))}%`;

/** Nearer to a limit than this, in baht, and whole baht could read as having reached it. */
const CLOSE = 10;

/** Baht next to the least it should be: whole, unless that would hide how far short it is. */
function bahtText(value: number, min: number): string {
  const short = value < min;
  if (Number.isInteger(min) && (!short || min - value >= CLOSE)) return fmtTHBClean(value);
  // Rounded down when short, so it never reads as having reached the limit.
  return fmtTHBClean(short ? Math.floor(value * 100 + 1e-6) / 100 : value, 2);
}

/** An amount set in the rules, in baht. */
export const amountText = (value: number) => bahtText(value, value);

/** A rule's limits in one line: "Target 80%, from 75% to 85%". */
export function limitsText(r: RuleResult): string {
  if (r.kind === "reserve") return `At least ${bahtText(r.min ?? 0, r.min ?? 0)}`;
  if (r.kind === "holding") return `At most ${pct(r.max ?? 0)} in any one`;
  if (r.kind === "split")
    return r.groups.map((g) => `${g.name} ${pct(g.target)}`).join(", ") + bandText(r.groups);
  const range = rangeText(r.min, r.max);
  return r.kind === "mix"
    ? `Target ${pct(r.target)}, ${range}`
    : range.charAt(0).toUpperCase() + range.slice(1);
}

/** The same limits at a glance, for a row: "70–90%", "Up to 12%". */
export function limitsShort(r: RuleResult | GroupResult): string {
  if ("kind" in r && r.kind === "reserve") return limitsText(r);
  const min = r.min || null;
  const max = r.max != null && r.max < 100 ? r.max : null;
  if (min != null && max != null) return `${Number(min.toFixed(4))}–${pct(max)}`;
  if (min != null) return `At least ${pct(min)}`;
  return max != null ? `Up to ${pct(max)}` : "";
}

function bandText(groups: readonly GroupResult[]): string {
  const band = Math.max(...groups.map((g) => Math.max(g.max - g.target, g.target - g.min)));
  return `, give or take ${pct(band)}`;
}

/** A least and a most, in words: "from 70% to 90%". Empty when there is neither. */
export function rangeText(min?: number | null, max?: number | null): string {
  if (min != null && max != null) return `from ${pct(min)} to ${pct(max)}`;
  if (min != null) return `at least ${pct(min)}`;
  return max != null ? `at most ${pct(max)}` : "";
}

/**
 * The rules themselves, one line each, for the change log and connected apps: what the target
 * says, not how the holdings stand. `portfolioName` turns an id into the user's name for it.
 */
export function describeRules(
  r: TargetRules,
  portfolioName: (id: string) => string | undefined = () => undefined,
): string[] {
  const where = (id?: string) => (id ? `"${portfolioName(id) ?? "a deleted portfolio"}"` : "");
  const fund = (f: FundRef) => (f.bucketId ? `${f.code} in ${where(f.bucketId)}` : f.code);
  const members = (g: RuleGroup) => {
    const list = [...g.funds.map(fund), ...g.indexes.map((i) => `any fund tracking ${i}`)];
    return list.join(", ") || "nothing in it yet";
  };
  const lines: string[] = [];
  if (r.mix) lines.push(`Stocks ${pct(r.mix.stocks)}, ${rangeText(r.mix.min, r.mix.max)}`);
  for (const p of r.parts) {
    const groups =
      p.groups.length === 1
        ? members(p.groups[0])
        : `${p.groups.map((g) => `${g.name} ${pct(g.pct)} (${members(g)})`).join(", ")}, give or take ${pct(p.band ?? 0)}`;
    const share = rangeText(p.min, p.max);
    lines.push(
      [
        `${p.name}: ${groups}`,
        ...(share ? [`${share} of the total`] : []),
        ...(p.maxHolding != null ? [`at most ${pct(p.maxHolding)} in any one`] : []),
      ].join("; "),
    );
  }
  if (r.reserve) lines.push(`Reserved cash: at least ${bahtText(r.reserve.min, r.reserve.min)}`);
  if (r.countAs.length > 0) {
    const items = r.countAs.map((c) => {
      const what = c.fund
        ? `${fund(c.fund)}${c.portfolioId ? ` in ${where(c.portfolioId)}` : ""}`
        : `the ${where(c.portfolioId)} portfolio`;
      return `${what} as ${pct(c.stocks)} stocks`;
    });
    lines.push(`Counted: ${items.join(", ")}`);
  }
  if (r.outside.length > 0) lines.push(`Not in a group: ${r.outside.map(fund).join(", ")}`);
  return lines;
}

/** What a rule is called where it stands alone, as in a list of rules. */
export function ruleName(r: RuleResult): string {
  if (r.kind === "split") return `Split inside ${r.name}`;
  return r.kind === "holding" ? `Largest in ${r.name}` : r.name;
}

/** One sentence on a rule outside its limits; null for any other rule. */
export function breachText(
  r: RuleResult,
  label: (code: string) => string = (c) => c,
): string | null {
  if (r.state !== "outside") return null;
  if (r.kind === "reserve") {
    const min = r.min ?? 0;
    const short = Math.max(0.01, min - r.value);
    return `Reserved cash is ${bahtText(r.value, min)}, ${fmtTHBClean(short, short < CLOSE || !Number.isInteger(min) ? 2 : 0)} short of ${bahtText(min, min)}.`;
  }
  if (r.kind === "split") {
    const off = r.groups.filter((g) => g.low > g.max + 1e-9 || g.high < g.min - 1e-9);
    // In a split of two, one side over is the other side under: say it once.
    const said = r.groups.length === 2 ? off.slice(0, 1) : off;
    return said
      .map((g) => {
        const over = g.low > g.max;
        return `${g.name} is ${nowText(g)} of ${r.name}, ${over ? "over" : "under"} its ${pct(over ? g.max : g.min)} limit.`;
      })
      .join(" ");
  }
  if (r.kind === "holding") {
    const names = r.over.map((h) => `${label(h.code)} (${shareText(h.pct, [r.max])})`).join(", ");
    return `Over the ${pct(r.max ?? 0)} limit for one holding in ${r.name}: ${names || "one holding"}.`;
  }
  const over = r.max != null && r.low > r.max;
  return `${r.name} ${r.kind === "mix" ? "are" : "is"} ${nowText(r)}, ${over ? "over" : "under"} the ${pct((over ? r.max : r.min) ?? 0)} limit.`;
}

/** Why a rule is a range or can't be worked out yet, and what would settle it; null when exact. */
export function openText(r: RuleResult): string | null {
  if (r.why.includes("empty")) return "Nothing held to measure yet.";
  if (!r.waits) return null;
  const { group, stocks, price, fx } = r.waits;
  const has = (n: number, what: string) =>
    n > 0 ? [`${count(n, "holding")} ${n === 1 ? "has" : "have"} ${what}`] : [];
  const needs = [
    ...(group > 0 ? [`${count(group, "holding")} ${group === 1 ? "is" : "are"} sorted`] : []),
    ...has(stocks, "a stocks %"),
    ...has(price, "a price"),
    ...has(fx, "an exchange rate"),
  ];
  if (needs.length === 0) return null;
  const list = needs.length > 1 ? `${needs.slice(0, -1).join(", ")} and ${needs.at(-1)}` : needs[0];
  const shown = r.kind === "split" ? r.groups.map(nowText) : [nowText(r)];
  const figure = shown.every((t) => t === "Not known yet")
    ? "Not known"
    : r.kind === "reserve"
      ? "Not exact"
      : "A range";
  return `${figure} until ${list}.`;
}

/**
 * What the card says under a rule that isn't exact. Holdings to sort are left out: the card
 * names them once, above every rule. A connected app reads one rule at a time, so it gets the
 * whole of {@link openText}.
 */
export function missingText(r: RuleResult): string | null {
  if (r.why.includes("empty")) return openText(r);
  const { price = 0, fx = 0 } = r.waits ?? {};
  const lacks = (n: number, what: string) =>
    n > 0 ? [`${count(n, "holding")} ${n === 1 ? "has" : "have"} no ${what}.`] : [];
  return [...lacks(price, "price"), ...lacks(fx, "exchange rate")].join(" ") || null;
}

/** What a holding needs before the rules can count it. */
export function toSortText(t: ToSort): string {
  const group = t.candidates ? "fits more than one group" : "needs a group";
  if (!t.needsGroup) return "needs a stocks %";
  if (!t.needsStocks) return group;
  return t.candidates ? `${group} and needs a stocks %` : `${group} and a stocks %`;
}

/**
 * What is behind {@link rulesHeadline} when a target isn't on plan: each rule past its limits,
 * else what is missing to check the rest.
 */
export function rulesDetail(r: RulesResult, label?: (code: string) => string): string {
  const off = r.rules.flatMap((x) => breachText(x, label) ?? []);
  if (off.length > 0) return off.join(" ");
  const open = r.rules.filter((x) => x.state === "unknown").map(ruleName);
  if (open.length === 0) return "Every rule is inside its limits.";
  const names = open.length < 3 ? open.join(" and ") : `${open.length} rules`;
  if (r.rules.some((x) => x.why.includes("sort")))
    return `Say which group they belong to, or how they count, so ${names} can be checked.`;
  if (r.rules.some((x) => x.why.includes("price")))
    return `${names} can be checked once every holding has a price.`;
  return `Nothing is held yet that ${names} could measure.`;
}

/** A rule past its limits, by name: "Largest in Themes is over its limit". */
function pastText(r: RuleResult): string {
  const side = (s: { low: number; max: number | null }) =>
    s.max != null && s.low > s.max ? "over" : "under";
  if (r.kind === "split") {
    const g = r.groups.find((x) => x.low > x.max + 1e-9 || x.high < x.min - 1e-9);
    if (g) return `${g.name} is ${side(g)} its limit`;
  }
  if (r.kind === "holding") return `${ruleName(r)} is over its limit`;
  if (r.kind === "mix") return `${ruleName(r)} are ${side(r)} their limit`;
  return `${ruleName(r)} is ${side(r)} its limit`;
}

/**
 * The card's own headline: a full sentence on the one rule past its limits, since no text
 * follows it there. Otherwise {@link rulesHeadline}.
 */
export function rulesTitle(r: RulesResult, label: (code: string) => string): string {
  const off = r.rules.filter((x) => x.state === "outside");
  if (off.length !== 1) return rulesHeadline(r);
  const [x] = off;
  const one = x.kind === "holding" && x.over.length === 1 ? x.over[0] : null;
  const said = one
    ? `${label(one.code)} is ${shareText(one.pct, [x.max])}, over its ${pct(x.max ?? 0)} limit.`
    : breachText(x, label);
  const sort = r.rules.some((y) => y.state === "unknown" && y.why.includes("sort"));
  return sort ? `${said} ${count(r.toSort.length, "holding")} to sort.` : (said ?? "");
}

/** The one line that sums a target up. */
export function rulesHeadline(r: RulesResult): string {
  if (r.state === "inside") return "On plan";
  const off = r.rules.filter((x) => x.state === "outside");
  const open = r.rules.filter((x) => x.state === "unknown");
  const parts = [
    ...(off.length === 1 ? [pastText(off[0])] : []),
    ...(off.length > 1 ? [`${count(off.length, "rule")} to look at`] : []),
    ...(open.some((x) => x.why.includes("sort"))
      ? [`${count(r.toSort.length, "holding")} to sort`]
      : []),
  ];
  if (parts.length > 0) return parts.join(", ");
  if (open.some((x) => x.why.includes("price")))
    return `${count(r.unpriced.length, "holding")} without a price`;
  return `${count(open.length, "rule")} can't be checked yet`;
}
