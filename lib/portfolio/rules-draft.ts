// The target editor's form, as typed, and the rules it stands for. Pure.

import { setTickerOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";
import { canonicalIndexName, isKnownIndex, sameIndex } from "@/lib/market/tracked-index";
import {
  completeRules,
  type FundRef,
  RulesError,
  refKind,
  type TargetRules,
  type TargetRulesInput,
} from "@/lib/portfolio/target-rules";

export interface GroupDraft {
  key: string;
  id?: string;
  name: string;
  pct: string;
  funds: FundRef[];
  indexes: string[];
  /** A fund code or an index, typed but not added yet. */
  typed: string;
}

export interface PartDraft {
  key: string;
  id?: string;
  name: string;
  groups: GroupDraft[];
  band: string;
  min: string;
  max: string;
  maxHolding: string;
}

export interface RulesDraft {
  stocks: string;
  min: string;
  max: string;
  /** The user set a stocks limit, so the target no longer fills them in. */
  limitsTouched: boolean;
  parts: PartDraft[];
  /** Baht as typed; null while the target has no reserve. */
  reserve: string | null;
}

let seq = 0;
const nextKey = () => `rule-${++seq}`;
const text = (n: number | undefined) => (n == null ? "" : String(n));

/** What a new target's limits start at, in points either side. */
const USUAL_BAND = 5;

export const blankGroup = (): GroupDraft => ({
  key: nextKey(),
  name: "",
  pct: "",
  funds: [],
  indexes: [],
  typed: "",
});

export const blankPart = (): PartDraft => ({
  key: nextKey(),
  name: "",
  groups: [blankGroup()],
  band: text(USUAL_BAND),
  min: "",
  max: "",
  maxHolding: "",
});

export const blankDraft = (): RulesDraft => ({
  stocks: "",
  min: "",
  max: "",
  limitsTouched: false,
  parts: [],
  reserve: null,
});

export function draftOf(r: TargetRules): RulesDraft {
  return {
    stocks: text(r.mix?.stocks),
    min: text(r.mix?.min),
    max: text(r.mix?.max),
    limitsTouched: r.mix != null,
    parts: r.parts.map((p) => ({
      key: nextKey(),
      id: p.id,
      name: p.name,
      band: text(p.band ?? (p.groups.length > 1 ? undefined : USUAL_BAND)),
      min: text(p.min),
      max: text(p.max),
      maxHolding: text(p.maxHolding),
      groups: p.groups.map((g) => ({
        ...blankGroup(),
        id: g.id,
        name: g.name,
        pct: text(g.pct),
        funds: g.funds,
        indexes: g.indexes,
      })),
    })),
    reserve: r.reserve ? r.reserve.min.toLocaleString("en-US", { maximumFractionDigits: 2 }) : null,
  };
}

/** The draft with a new stocks target; until the user sets a limit, both follow it. */
export function withStocks(d: RulesDraft, stocks: string): RulesDraft {
  if (d.limitsTouched) return { ...d, stocks };
  const n = Number(stocks.replace(/[%\s]/g, ""));
  const known = stocks.trim() !== "" && n >= 0 && n <= 100;
  return {
    ...d,
    stocks,
    min: known ? text(Math.max(0, n - USUAL_BAND)) : "",
    max: known ? text(Math.min(100, n + USUAL_BAND)) : "",
  };
}

/**
 * The group with a fund code or an index added, by what the text is: a code in `codes` is a
 * fund, a known index's name is that index, and any other name of several words is an index,
 * since a fund's code has no spaces.
 */
export function withTyped(g: GroupDraft, codes: readonly string[] = []): GroupDraft {
  const typed = g.typed.trim();
  const clear = { ...g, typed: "" };
  if (!typed) return clear;
  const isCode = codes.some((c) => c.toLowerCase() === typed.toLowerCase());
  return !isCode && (isKnownIndex(typed) || /\s/.test(typed))
    ? withIndex(clear, typed)
    : withFund(clear, typed);
}

export function withFund(g: GroupDraft, code: string, quoteSource?: string): GroupDraft {
  const kind = refKind(quoteSource);
  const added: FundRef = { code, ...(kind ? { kind } : {}) };
  const there = g.funds.some((f) => !f.bucketId && mayBeSame(added, f));
  return { ...g, typed: "", funds: there ? g.funds : [...g.funds, added] };
}

/** Whether a fund added here could be `ref`; a Thai stock may be given by its plain code. */
function mayBeSame(added: FundRef, ref: FundRef): boolean {
  if (added.kind && (ref.bucketId || (ref.kind && ref.kind !== added.kind))) return false;
  const code = tickerKey(ref.code);
  return tickerKey(added.code) === code || setTickerOf(added.code) === code;
}

/** The holdings not in a group, without the ones this draft now puts in one. */
function stillOutside(parts: TargetRulesInput["parts"], previous?: TargetRules | null) {
  const key = (f: FundRef) => JSON.stringify(f);
  const had = new Set(previous?.parts.flatMap((p) => p.groups.flatMap((g) => g.funds.map(key))));
  const added = (parts ?? []).flatMap((p) =>
    p.groups.flatMap((g) => (g.funds ?? []).filter((f) => !had.has(key(f)))),
  );
  return previous?.outside.filter((f) => !added.some((a) => mayBeSame(a, f)));
}

export function withIndex(g: GroupDraft, name: string): GroupDraft {
  const index = canonicalIndexName(name);
  const there = g.indexes.some((i) => sameIndex(i, index));
  return { ...g, typed: "", indexes: there ? g.indexes : [...g.indexes, index] };
}

class DraftError extends Error {}

function number(typed: string, what: string): number | undefined {
  const clean = typed.replace(/[%,\s฿]/g, "");
  if (clean === "") return undefined;
  const n = Number(clean);
  if (!Number.isFinite(n) || n < 0) throw new DraftError(`${what} isn't a number.`);
  return n;
}

function share(typed: string, what: string): number | undefined {
  const n = number(typed, what);
  if (n != null && n > 100) throw new DraftError(`${what} is over 100%.`);
  return n;
}

/**
 * The rules a draft stands for, or the first thing wrong with it in words. What the form
 * doesn't show (how holdings count, and those not in a group) is kept from `previous`.
 * Text still in an add field counts as added; `codes` are the ones the user holds.
 */
export function rulesOfDraft(
  d: RulesDraft,
  previous?: TargetRules | null,
  codes?: readonly string[],
): { rules: TargetRulesInput } | { problem: string } {
  try {
    const stocks = share(d.stocks, "The stocks target");
    const min = share(d.min, "The lowest stocks share");
    const max = share(d.max, "The highest stocks share");
    if (stocks == null && (min != null || max != null))
      throw new DraftError("Give a stocks target to go with its limits.");
    const reserve = d.reserve === null ? undefined : number(d.reserve, "The reserved cash");
    if (d.reserve !== null && !reserve)
      throw new DraftError("Give the reserved cash in baht, or remove it.");
    const parts: TargetRulesInput["parts"] = d.parts.map((p, i) => {
      const name = p.name.trim();
      if (!name) throw new DraftError(`Give part ${i + 1} a name.`);
      const split = p.groups.length > 1;
      return {
        ...(p.id ? { id: p.id } : {}),
        name,
        min: share(p.min, `${name}: the lowest share`),
        max: share(p.max, `${name}: the highest share`),
        maxHolding: share(p.maxHolding, `${name}: the most for any one holding`),
        band: split ? share(p.band, `${name}: "give or take"`) : undefined,
        groups: p.groups.map((g, gi) => {
          const groupName = split ? g.name.trim() : name;
          if (!groupName) throw new DraftError(`${name}: give group ${gi + 1} a name.`);
          const { funds, indexes } = withTyped(g, codes);
          return {
            ...(g.id ? { id: g.id } : {}),
            name: groupName,
            pct: split ? share(g.pct, `${name}: the share of ${groupName}`) : 100,
            funds,
            indexes,
          };
        }),
      };
    });
    const rules: TargetRulesInput = {
      ...(stocks == null ? {} : { mix: { stocks, min, max } }),
      parts,
      ...(reserve ? { reserve: { min: reserve } } : {}),
      countAs: previous?.countAs,
      outside: stillOutside(parts, previous),
    };
    completeRules(rules, nextKey, previous);
    return { rules };
  } catch (e) {
    if (e instanceof DraftError || e instanceof RulesError) return { problem: e.message };
    throw e;
  }
}
