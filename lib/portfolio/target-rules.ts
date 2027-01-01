// A target made of named rules: an overall mix, parts that any fitting fund can fill, limits
// and a cash reserve. Pure and client-safe. `evaluateRules` (evaluate-rules.ts) works them
// out; the rationale is in docs/explanation/portfolio-health.md.
//
// Everything the user decides about a target lives inside its rules (which fund is in which
// group, how a mixed fund counts), so copying, undoing or deleting the target carries it along.

import { z } from "zod";
import { positionRef, tickerKey } from "@/lib/market/sources";
import { canonicalIndexName, sameIndex } from "@/lib/market/tracked-index";

/** The only rules version this app reads. Another one is refused, never guessed at. */
export const RULES_VERSION = 1;

const pct = z.number().finite().min(0).max(100);
const name = z.string().trim().min(1).max(80);
const id = z.string().regex(/^[\w-]{1,64}$/);

/**
 * One fund, stock or cash account the user named. `projId` pins a Thai fund past its code,
 * which can be renamed or taken by another fund. `bucketId` is set for a cash account only:
 * two portfolios can each have a "Savings". `kind` tells a listed security from a Thai fund,
 * since one code can be both; without it the code means either.
 */
export const fundRef = z.object({
  code: z.string().trim().min(1).max(200),
  projId: z.string().trim().min(1).max(64).optional(),
  bucketId: z.string().trim().min(1).max(64).optional(),
  kind: z.enum(["listed", "fund"]).optional(),
});
export type FundRef = z.infer<typeof fundRef>;

const limits = { min: pct.optional(), max: pct.optional() };

const group = z.object({
  id,
  name,
  /** Share of its part, in %. */
  pct,
  /** Indexes whose trackers belong here without being named. */
  indexes: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  funds: z.array(fundRef).max(200).default([]),
});
export type RuleGroup = z.infer<typeof group>;

const part = z.object({
  id,
  name,
  groups: z.array(group).min(1).max(20),
  /** How far each group may be from its share, in points either way. */
  band: pct.optional(),
  /** Least and most share of the base money. */
  ...limits,
  /** Most for any one holding in it, as a share of the base money. */
  maxHolding: pct.optional(),
});
export type RulePart = z.infer<typeof part>;

/**
 * How money counts in the overall mix when its asset class can't say, as a stocks %.
 * A fund: wherever it counts toward the target. A portfolio: one marked "no target". Both: a
 * holding marked "no target" in that portfolio. Without one, no-target money is left out.
 */
const countAs = z
  .object({
    portfolioId: z.string().trim().min(1).max(64).optional(),
    fund: fundRef.optional(),
    stocks: pct,
  })
  .refine((c) => c.portfolioId || c.fund, { message: "Say which fund or portfolio this is for." });
export type CountAs = z.infer<typeof countAs>;

const shape = z.object({
  version: z.literal(RULES_VERSION),
  /** Stocks %; the rest is steady (bonds and cash to invest). */
  mix: z.object({ stocks: pct, ...limits }).optional(),
  parts: z.array(part).max(20).default([]),
  /** Least cash to keep reserved, in baht. */
  reserve: z.object({ min: z.number().finite().positive().max(1e12) }).optional(),
  countAs: z.array(countAs).max(500).default([]),
  /** Holdings the user said are not in a group, so they stop needing to be sorted. */
  outside: z.array(fundRef).max(500).default([]),
});
export type TargetRules = z.infer<typeof shape>;

/** How far a split may be from 100 and still read as complete. */
const SUM_TOLERANCE = 0.01;

/** Two refs to the same fund. One code can be two funds, when a new fund took it. */
const refKey = (f: FundRef) =>
  [f.bucketId, f.projId, f.kind, tickerKey(f.code)].map((x) => x ?? "").join("\n");

/** What a price source says a ref is; undefined for cash and for what the user prices. */
export const refKind = (quoteSource: string | null | undefined): FundRef["kind"] =>
  quoteSource === "market" ? "listed" : quoteSource === "thai_mutual_fund" ? "fund" : undefined;

/** What is wrong with the rules, in words to show; empty when they can be checked. */
export function rulesProblems(r: TargetRules): string[] {
  const out: string[] = [];
  const order = (what: string, lo?: number, hi?: number, target?: number) => {
    if (lo != null && hi != null && lo > hi)
      out.push(`${what}: the lower limit is above the upper limit.`);
    else if (target != null && ((lo != null && target < lo) || (hi != null && target > hi)))
      out.push(`${what}: the target is outside its own limits.`);
  };
  if (!r.mix && r.parts.length === 0 && !r.reserve) out.push("Add at least one rule.");
  if (r.mix) {
    if (r.mix.min == null && r.mix.max == null)
      out.push("Stocks: set a lower or an upper limit, so there is something to check.");
    order("Stocks", r.mix.min, r.mix.max, r.mix.stocks);
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  const indexes = new Map<string, string>();
  const funds = new Map<string, string>();
  const once = (seen: Map<string, string>, key: string, label: string, where: string) => {
    const other = seen.get(key);
    if (other) out.push(`${label} is in both ${other} and ${where}. It can be in one only.`);
    else seen.set(key, where);
  };
  for (const p of r.parts) {
    order(p.name, p.min, p.max);
    const key = p.name.toLowerCase();
    if (names.has(key)) out.push(`Two parts are named ${p.name}.`);
    names.add(key);
    const groupNames = new Set(p.groups.map((g) => g.name.toLowerCase()));
    if (groupNames.size < p.groups.length) out.push(`${p.name}: two groups have the same name.`);
    for (const x of [p.id, ...p.groups.map((g) => g.id)]) {
      if (ids.has(x)) out.push(`The id ${x} is used twice.`);
      ids.add(x);
    }
    const sum = p.groups.reduce((s, g) => s + g.pct, 0);
    if (Math.abs(sum - 100) > SUM_TOLERANCE)
      out.push(`${p.name}: its groups add up to ${Number(sum.toFixed(2))}%, not 100%.`);
    if (p.groups.length > 1 && p.band == null)
      out.push(`${p.name}: say how far each group may be from its share.`);
    if (p.groups.length === 1 && p.min == null && p.max == null && p.maxHolding == null)
      out.push(`${p.name}: set a limit, so there is something to check.`);
    for (const g of p.groups) {
      const where = p.groups.length > 1 ? `${p.name} / ${g.name}` : p.name;
      for (const i of g.indexes) once(indexes, i.toLowerCase(), i, where);
      for (const f of g.funds) once(funds, refKey(f), f.code, where);
    }
  }
  for (const f of r.outside) once(funds, refKey(f), f.code, "the holdings not in a group");
  const counted = new Set<string>();
  for (const c of r.countAs) {
    const key = `${c.portfolioId ?? ""}\n${c.fund ? refKey(c.fund) : ""}`;
    if (counted.has(key)) out.push(`${c.fund?.code ?? "A portfolio"} has two stocks shares.`);
    counted.add(key);
  }
  return out;
}

/** Rules as stored: complete, with ids, and something to check in each. */
export const targetRules = shape.superRefine((r, ctx) => {
  for (const message of rulesProblems(r)) ctx.addIssue({ code: "custom", message });
});

/**
 * Rules as a person or an agent gives them: ids may be left out, and so may the share of a
 * part's only group. {@link completeRules} fills both in.
 */
export const targetRulesInput = shape.omit({ version: true, parts: true }).extend({
  version: z.literal(RULES_VERSION).default(RULES_VERSION),
  parts: z
    .array(
      part.omit({ id: true, groups: true }).extend({
        id: id.optional(),
        groups: z
          .array(
            group.omit({ id: true, pct: true }).extend({ id: id.optional(), pct: pct.optional() }),
          )
          .min(1)
          .max(20),
      }),
    )
    .max(20)
    .default([]),
});
export type TargetRulesInput = z.input<typeof targetRulesInput>;

/** Thrown when rules can't be used; the message is safe to show. */
export class RulesError extends Error {}

/**
 * Check given rules and fill in what was left out. A part or group given without an id keeps
 * the id it had in `previous` under the same name, so a rename or reorder by someone who
 * passes ids, and an edit by someone who doesn't, both keep the same group.
 */
export function completeRules(
  input: TargetRulesInput,
  newId: () => string,
  previous?: TargetRules | null,
): TargetRules {
  const read = targetRulesInput.safeParse(input);
  if (!read.success) throw new RulesError(firstIssue(read.error));
  const given = read.data;
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const used = new Set(given.parts.flatMap((p) => [p.id, ...p.groups.map((g) => g.id)]));
  const keep = (old: string | undefined) => {
    const next = old && !used.has(old) ? old : newId();
    used.add(next);
    return next;
  };
  const rules = {
    ...given,
    parts: given.parts.map((p) => {
      const was = previous?.parts.find((q) => (p.id ? q.id === p.id : same(q.name, p.name)));
      return {
        ...p,
        id: p.id ?? keep(was?.id),
        groups: p.groups.map((g) => ({
          ...g,
          id: g.id ?? keep(was?.groups.find((h) => same(h.name, g.name))?.id),
          pct: g.pct ?? (p.groups.length === 1 ? 100 : Number.NaN),
          indexes: [...new Set(g.indexes.map(canonicalIndexName))],
        })),
      };
    }),
  };
  const blank = rules.parts.find((p) => p.groups.some((g) => Number.isNaN(g.pct)));
  if (blank) throw new RulesError(`${blank.name}: each group needs a share, in %.`);
  const done = targetRules.safeParse(rules);
  if (!done.success) throw new RulesError(firstIssue(done.error));
  return done.data;
}

function firstIssue(e: z.ZodError): string {
  const i = e.issues[0];
  return i.code === "custom" || i.path.length === 0
    ? i.message
    : `${i.path.join(".")}: ${i.message}`;
}

export const UNREADABLE_TARGET =
  "This target was made by a newer version of Macrotide, which this one can't read.";

/** What a stored target is: rules, rules this version can't read, or an older list of funds. */
export type StoredRules =
  { kind: "rules"; rules: TargetRules } | { kind: "unreadable" } | { kind: "allocation" };

/**
 * Read a stored target. Rules are stored with an empty `allocation`, so a row with both had its
 * list of funds edited later, by a version of the app from before rules: the list is then what
 * the user last asked for.
 */
export function readStoredRules(row: {
  rules?: unknown;
  allocation?: readonly unknown[] | null;
}): StoredRules {
  if (row.rules == null || (row.allocation?.length ?? 0) > 0) return { kind: "allocation" };
  const read = targetRules.safeParse(row.rules);
  return read.success ? { kind: "rules", rules: read.data } : { kind: "unreadable" };
}

// ── Matching a holding ──────────────────────────────────────────────────

/** The fields that say which fund a holding is. */
export interface HeldIdentity {
  ticker: string;
  bucketId?: string;
  quoteSource?: string;
  positionKey?: string | null;
  ledgerTicker?: string;
  catalogProjId?: string | null;
}

/**
 * Whether `ref` names this holding. A renamed fund matches under either code. Where both
 * sides know the fund itself it must agree, so a code another fund took stays with the fund
 * the user meant; where the ref doesn't, a plain code means the fund that has it now.
 */
export function refMatches(ref: FundRef, h: HeldIdentity): boolean {
  const isCash = h.quoteSource === "cash";
  if (isCash !== (ref.bucketId != null)) return false;
  const kind = refKind(h.quoteSource);
  if (ref.kind && kind && ref.kind !== kind) return false;
  const code = tickerKey(ref.code);
  if (isCash) return ref.bucketId === h.bucketId && tickerKey(h.ticker) === code;
  const position = positionRef(h);
  const pinned = ref.projId != null && h.catalogProjId != null;
  if (pinned && ref.projId !== h.catalogProjId) return false;
  if (position.startsWith("@") && !pinned) return tickerKey(position) === code;
  return [position, h.ticker, h.ledgerTicker].some((c) => c != null && tickerKey(c) === code);
}

/** The ref to store for a holding. */
export function refFor(h: HeldIdentity): FundRef {
  if (h.quoteSource === "cash") return { code: h.ticker, bucketId: h.bucketId ?? "" };
  const kind = refKind(h.quoteSource);
  return {
    code: h.ticker,
    ...(h.catalogProjId ? { projId: h.catalogProjId } : {}),
    ...(kind ? { kind } : {}),
  };
}

/** Whether a group takes trackers of this exact index. */
export function groupTracks(g: RuleGroup, index: string | null | undefined): boolean {
  return g.indexes.some((i) => sameIndex(i, index));
}

/** A ref read as the holding it names, for one that isn't held now. */
export const identityOf = (f: FundRef): HeldIdentity => ({
  ticker: f.code,
  ...(f.bucketId ? { bucketId: f.bucketId, quoteSource: "cash" } : {}),
  ...(f.projId ? { catalogProjId: f.projId } : {}),
  ...(f.kind ? { quoteSource: f.kind === "fund" ? "thai_mutual_fund" : "market" } : {}),
});

// ── Sorting a holding ───────────────────────────────────────────────────

/**
 * The rules with one holding put in a group, or taken out of every one when `groupId` is null. It leaves
 * wherever it was named before. Throws {@link RulesError} for a group the target doesn't have.
 */
export function placeHolding(
  rules: TargetRules,
  h: HeldIdentity,
  groupId: string | null,
): TargetRules {
  if (groupId !== null && !rules.parts.some((p) => p.groups.some((g) => g.id === groupId)))
    throw new RulesError("That group isn't in this target any more.");
  const without = (list: FundRef[]) => list.filter((f) => !refMatches(f, h));
  return {
    ...rules,
    parts: rules.parts.map((p) => ({
      ...p,
      groups: p.groups.map((g) => ({
        ...g,
        funds: [...without(g.funds), ...(g.id === groupId ? [refFor(h)] : [])],
      })),
    })),
    outside: [...without(rules.outside), ...(groupId === null ? [refFor(h)] : [])],
  };
}

/**
 * The rules with how one holding or "no target" portfolio counts as stocks, or without it when
 * `stocks` is null. Give a holding alone for one that counts toward the target, the portfolio
 * alone for a whole "no target" one, and both for a holding marked "no target" in it.
 */
export function countHolding(
  rules: TargetRules,
  what: { portfolioId?: string; holding?: HeldIdentity },
  stocks: number | null,
): TargetRules {
  const { portfolioId, holding } = what;
  const others = rules.countAs.filter(
    (c) =>
      c.portfolioId !== portfolioId ||
      (holding ? !c.fund || !refMatches(c.fund, holding) : c.fund != null),
  );
  const entry = {
    ...(portfolioId ? { portfolioId } : {}),
    ...(holding ? { fund: refFor(holding) } : {}),
  };
  return { ...rules, countAs: stocks === null ? others : [...others, { ...entry, stocks }] };
}
