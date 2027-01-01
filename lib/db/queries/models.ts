import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { isSetTicker, setTickerOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";
import {
  computeModelFigures,
  fillSleeveColors,
  isAssetClass,
  isMixComplete,
  MIX_TOTAL_TOLERANCE,
  type ModelFigures,
  type SleeveFacts,
} from "@/lib/portfolio/model-figures";
import {
  completeRules,
  countHolding,
  type FundRef,
  fundRef,
  identityOf,
  placeHolding,
  RulesError,
  readStoredRules,
  refFor,
  refKind,
  refMatches,
  type TargetRules,
  type TargetRulesInput,
  targetRules,
  targetRulesInput,
  UNREADABLE_TARGET,
} from "@/lib/portfolio/target-rules";
import { getDb, getMarketDb } from "../context";
import { buckets, fundShareClasses, type ModelMixSlice, modelPortfolios } from "../schema";
import { getBucket, listBuckets, updateBucket } from "./buckets";
import { resolveCatalogSymbol } from "./funds";
import { catalogMetadataForHoldings } from "./holding-enrichment";
import { listHoldings } from "./holdings";
import { listedQuoteSources } from "./listed-codes";
import { getPlan, upsertPlan } from "./plan";
import { ownedBy, ownerId, pickEditable } from "./scope";
import { setFactsByTicker } from "./set-securities";
import { getUsSecuritiesBySymbols } from "./us-securities";

/** A stored row, exactly as it is in the table. */
export type ModelPortfolioRow = typeof modelPortfolios.$inferSelect;
export type ModelPortfolioInsert = typeof modelPortfolios.$inferInsert;

/** How a user-owned template's figures were estimated (see model-figures.ts). */
export interface ModelEstimate {
  terCoverage: number;
  unclassifiedPct: number;
}

/**
 * A template as the app reads it. A user-owned template's return, volatility
 * and fee are estimated from its mix when read (`estimate` says how); a
 * built-in keeps its curated figures.
 */
export type ModelPortfolio = ModelPortfolioRow & {
  /**
   * What kind of target this is: a list of funds (`allocation`), named `rules`, or rules this
   * version of the app can't read, which nothing may measure against. `rules` is null unless
   * the kind is "rules".
   */
  kind: "allocation" | "rules" | "unreadable";
  estimate?: ModelEstimate;
};

/**
 * The columns a model-portfolio update may change. Ownership, the id, the
 * creation time and `builtIn` are server-managed, and so are the figures:
 * a user-owned template's return, volatility and fee are estimated from its mix.
 */
export const MODEL_PORTFOLIO_EDITABLE_FIELDS = [
  "name",
  "tagline",
  "blurb",
  "allocation",
  "rules",
  "horizon",
  "risk",
  "pros",
  "cons",
] as const;
export type ModelPortfolioUpdate = Partial<
  Pick<ModelPortfolioInsert, (typeof MODEL_PORTFOLIO_EDITABLE_FIELDS)[number]>
>;

const shortText = (max: number) => z.string().trim().max(max);
const listOfText = z.array(z.string().max(500)).max(50);

/** The asset classes a sleeve may state for itself. */
export const SLEEVE_ASSET_CLASSES = ["equity", "bond", "mixed", "alternative", "cash"] as const;

/** One sleeve of a template's mix (`ModelMixSlice`). A missing color is filled in. */
export const allocationSlice = z.object({
  label: z.string().trim().min(1).max(200),
  pct: z.number().finite().min(0).max(100),
  ticker: z.string().trim().max(64).optional(),
  color: z.string().trim().max(64).optional(),
  assetClass: z.enum(SLEEVE_ASSET_CLASSES).optional(),
});

/** A template's mix: 1–100 sleeves adding up to 100%. */
export const allocationList = z
  .array(allocationSlice)
  .min(1)
  .max(100)
  .refine(isMixComplete, {
    message: `The sleeves must add up to 100% (within ${MIX_TOTAL_TOLERANCE}).`,
  });

const modelFields = z.object({
  name: z.string().trim().min(1).max(200),
  tagline: shortText(500).nullish(),
  blurb: z.string().max(5000).nullish(),
  allocation: allocationList.optional(),
  rules: targetRulesInput.optional(),
  horizon: shortText(200).nullish(),
  risk: shortText(200).nullish(),
  pros: listOfText.nullish(),
  cons: listOfText.nullish(),
});

/**
 * Request body for creating a model portfolio: the editable fields, each
 * type-checked; unknown keys (id, owner, `builtIn`, timestamps, figures) are
 * dropped, so the server alone sets them. It needs a name, and either a list of
 * funds or rules.
 */
export const modelCreateBody = modelFields
  /** The template this one copies: what its rules say about a portfolio deleted since is dropped. */
  .extend({ copyOf: z.string().max(200).optional() })
  .refine((m) => !m.allocation !== !m.rules, {
    message: "Give either a mix of funds or rules, not both.",
    path: ["allocation"],
  });

/**
 * Request body for updating a model portfolio: any subset of the create fields.
 * `name`, `allocation` and `rules` can be changed but not cleared.
 */
const modelPatch = modelFields.partial().extend({
  /** Sort holdings in a target made of rules, all or none, leaving the rest of it as it is. */
  sort: z
    .array(
      z.object({
        place: z.object({ fund: fundRef, groupId: z.string().max(64).nullable() }).optional(),
        count: z
          .object({
            portfolioId: z.string().min(1).max(64).optional(),
            fund: fundRef.optional(),
            stocks: z.number().finite().min(0).max(100).nullable(),
          })
          .refine((c) => c.portfolioId || c.fund, { message: "Say which fund or portfolio." })
          .optional(),
      }),
    )
    .min(1)
    .max(500)
    .optional(),
});
export const modelUpdateBody = modelPatch.refine(
  (m) => !m.sort || Object.values(m).filter((v) => v !== undefined).length === 1,
  { message: "Sort holdings on their own, not with other changes.", path: ["sort"] },
);

export type ModelSleeveInput = z.infer<typeof allocationSlice>;

/**
 * Give every sleeve a color, drop empty tickers, and spell each cataloged ticker
 * the way the catalog does, so "voo" is saved as "VOO".
 */
export function normalizeMix(mix: readonly ModelSleeveInput[]): ModelMixSlice[] {
  const spelling = catalogSpellings(mix.flatMap((s) => (s.ticker?.trim() ? [s.ticker] : [])));
  return fillSleeveColors(mix).map(({ ticker, assetClass, ...rest }) => {
    const typed = ticker?.trim();
    return {
      ...rest,
      ...(typed ? { ticker: spelling.get(tickerKey(typed)) ?? typed } : {}),
      ...(assetClass ? { assetClass } : {}),
    };
  });
}

/** Each cataloged ticker's own spelling (a Thai share class, else a US security), by `tickerKey`. */
function catalogSpellings(tickers: string[]): Map<string, string> {
  const keys = [...new Set(tickers.map(tickerKey).filter(Boolean))];
  const out = new Map<string, string>();
  if (keys.length === 0) return out;
  try {
    const thai = getMarketDb()
      .select({ ticker: fundShareClasses.ticker })
      .from(fundShareClasses)
      .where(inArray(sql`upper(${fundShareClasses.ticker})`, keys))
      .all();
    for (const { ticker } of thai) if (ticker) out.set(tickerKey(ticker), ticker);
    for (const u of getUsSecuritiesBySymbols(keys.filter((k) => !out.has(k)))) {
      out.set(tickerKey(u.symbol), u.symbol);
    }
    // A code only a Thai stock uses is targeted under the ticker it is held as.
    const { setOnly } = listedQuoteSources(keys.filter((k) => !out.has(k)));
    for (const code of setOnly) out.set(code, setTickerOf(code));
  } catch (err) {
    // Without the regenerable market DB a ticker keeps the spelling it was given.
    console.error("[models] catalog lookup for ticker spelling failed:", err);
  }
  return out;
}

/**
 * Rules ready to store: checked, with ids, and each fund pinned to the fund it means now, so
 * it stays that fund when its code is renamed or taken by another. Throws {@link TargetError}.
 * `previous` is what the same target had, whose ids carry over.
 */
export function prepareRules(input: TargetRulesInput, previous?: TargetRules | null): TargetRules {
  let rules: TargetRules;
  try {
    rules = completeRules(input, randomUUID, previous);
  } catch (e) {
    if (e instanceof RulesError) throw new TargetError(e.message);
    throw e;
  }
  const holdings = listHoldings();
  const before = previous
    ? [
        ...previous.parts.flatMap((p) => p.groups.flatMap((g) => g.funds)),
        ...previous.outside,
        ...previous.countAs.flatMap((c) => c.fund ?? []),
      ]
    : [];
  /** What a bare code already meant in this target, when it meant one thing. */
  const meant = (f: FundRef) => {
    const named = before.filter(
      (b) => tickerKey(b.code) === tickerKey(f.code) && (!f.kind || !b.kind || b.kind === f.kind),
    );
    const one = named[0];
    const same = (b: FundRef) =>
      b.projId === one.projId && b.bucketId === one.bucketId && b.kind === one.kind;
    return named.every(same) ? one : null;
  };
  const portfolios = new Set(listBuckets().map((b) => b.id));
  const had = new Set(previous?.countAs.map((c) => c.portfolioId));
  const loose = [
    ...rules.parts.flatMap((p) => p.groups.flatMap((g) => g.funds)),
    ...rules.outside,
    ...rules.countAs.flatMap((c) => c.fund ?? []),
  ].filter((f) => !f.bucketId && !f.projId && !holdings.some((h) => refMatches(f, h)));
  const spelling = catalogSpellings(loose.map((f) => f.code));
  const pin = (f: FundRef): FundRef => {
    if (f.bucketId || f.projId) return f;
    const exact = holdings.filter((h) => refMatches(f, h));
    // People and agents give a Thai stock's plain code; it is held under its ticker.
    const thai = { ...f, code: setTickerOf(f.code) };
    const held = exact.length > 0 ? exact : holdings.filter((h) => refMatches(thai, h));
    const mine = held[0];
    const was = meant(f);
    // A cash account's name that a security held now also has means the security.
    if (was && !(was.bucketId && mine)) return was;
    if (new Set(held.map((h) => refKind(h.quoteSource))).size > 1)
      throw new TargetError(
        `You hold both a listed security and a Thai fund with the code ${f.code}. Say which one it is.`,
      );
    if (mine) return refFor(mine);
    const accounts = holdings.filter(
      (h) => h.quoteSource === "cash" && tickerKey(h.ticker) === tickerKey(f.code),
    );
    if (accounts.length > 1)
      throw new TargetError(`More than one cash account is named ${f.code}. Say which portfolio.`);
    if (accounts.length === 1) return refFor(accounts[0]);
    const code = spelling.get(tickerKey(f.code)) ?? f.code;
    const projId = f.kind === "listed" ? undefined : resolveCatalogSymbol({ ticker: code })?.projId;
    const kind = projId ? "fund" : isSetTicker(code) ? "listed" : f.kind;
    return { code, ...(projId ? { projId } : {}), ...(kind ? { kind } : {}) };
  };
  const countAs = rules.countAs.filter((c) => {
    if (!c.portfolioId || portfolios.has(c.portfolioId)) return true;
    // A portfolio deleted since just falls away; a new id that isn't theirs is a mistake.
    if (had.has(c.portfolioId)) return false;
    throw new TargetError("That portfolio isn't one of yours.");
  });
  const pinned = targetRules.safeParse({
    ...rules,
    parts: rules.parts.map((p) => ({
      ...p,
      groups: p.groups.map((g) => ({ ...g, funds: g.funds.map(pin) })),
    })),
    outside: rules.outside.map(pin),
    countAs: countAs.map((c) => (c.fund ? { ...c, fund: pin(c.fund) } : c)),
  });
  // Two spellings of one fund are only seen to be the same once both are settled.
  if (!pinned.success) throw new TargetError(pinned.error.issues[0].message);
  return pinned.data;
}

/** A change to where one holding belongs, or to how one counts as stocks. */
export interface SortChange {
  place?: { fund: FundRef; groupId: string | null };
  count?: { portfolioId?: string; fund?: FundRef; stocks: number | null };
}

/**
 * Sort holdings in one of the caller's own targets made of rules, all of them or none. Worked
 * out on the rules as they are now, so it never writes back an older copy of the rest.
 * Undefined when there is no such target of theirs; throws {@link TargetError} when it can't
 * be done.
 */
export function sortInTarget(
  id: string,
  changes: readonly SortChange[],
): ModelPortfolioRow | undefined {
  const row = getOwnModelRow(id);
  if (!row) return undefined;
  const stored = readStoredRules(row);
  if (stored.kind !== "rules")
    throw new TargetError(
      stored.kind === "unreadable"
        ? UNREADABLE_TARGET
        : "This target is a list of funds, so there is nothing to sort.",
    );
  const holdings = listHoldings();
  const identity = (f: FundRef) => holdings.find((h) => refMatches(f, h)) ?? identityOf(f);
  let { rules } = stored;
  try {
    for (const { place, count } of changes) {
      if (place) rules = placeHolding(rules, identity(place.fund), place.groupId);
      if (count) {
        const { portfolioId, fund, stocks } = count;
        rules = countHolding(
          rules,
          { portfolioId, ...(fund ? { holding: identity(fund) } : {}) },
          stocks,
        );
      }
    }
  } catch (e) {
    if (e instanceof RulesError) throw new TargetError(e.message);
    throw e;
  }
  return updateModelPortfolio(id, { rules: prepareRules(rules, stored.rules) });
}

// ── Figures ─────────────────────────────────────────────────────────────

interface TickerFacts {
  assetClass: string | null;
  ter: number | null;
}

/**
 * What the market catalog knows about each ticker: a Thai fund share class
 * (its class and fee), else a US security (an ETF's class and expense ratio; a
 * single stock is equity with no fee). One batched lookup per call. Fees come
 * out in percent points, the unit the Thai catalog uses; a US expense ratio is
 * stored as a fraction (0.0003 = 0.03%).
 */
function catalogFacts(tickers: string[]): Map<string, TickerFacts> {
  const keys = [...new Set(tickers.map(tickerKey).filter(Boolean))];
  const out = new Map<string, TickerFacts>();
  if (keys.length === 0) return out;
  try {
    const thai = catalogMetadataForHoldings(keys);
    for (const [k, m] of thai) out.set(k, { assetClass: m.assetClass, ter: m.ter });
    for (const [k, s] of setFactsByTicker(keys))
      out.set(k, { assetClass: s.assetClass, ter: s.instrumentType === "stock" ? 0 : null });
    for (const u of getUsSecuritiesBySymbols(keys.filter((k) => !out.has(k)))) {
      const stock = u.securityType === "stock";
      out.set(tickerKey(u.symbol), {
        assetClass: u.assetClass ?? (stock ? "equity" : null),
        ter: u.ter != null ? u.ter * 100 : stock ? 0 : null,
      });
    }
  } catch (err) {
    // The catalog lives in the regenerable market DB; without it the figures
    // fall back to what each sleeve states.
    console.error("[models] catalog lookup for template figures failed:", err);
  }
  return out;
}

function sleeveFacts(
  mix: readonly ModelMixSlice[],
  catalog: Map<string, TickerFacts>,
): SleeveFacts[] {
  return mix.map((s) => {
    const known = s.ticker ? catalog.get(tickerKey(s.ticker)) : undefined;
    const cls = known?.assetClass ?? s.assetClass ?? null;
    return { assetClass: isAssetClass(cls) ? cls : null, ter: known?.ter ?? null };
  });
}

/** Estimate a mix's return, volatility and fee from the catalog and the per-class assumptions. */
export function estimateMix(mix: readonly ModelMixSlice[]): ModelFigures {
  const catalog = catalogFacts(mix.flatMap((s) => (s.ticker ? [s.ticker] : [])));
  return computeModelFigures(mix, sleeveFacts(mix, catalog));
}

function withEstimates(rows: ModelPortfolioRow[]): ModelPortfolio[] {
  const custom = rows.filter((r) => !r.builtIn && readStoredRules(r).kind === "allocation");
  const catalog = catalogFacts(
    custom.flatMap((r) => (r.allocation ?? []).flatMap((s) => (s.ticker ? [s.ticker] : []))),
  );
  return rows.map((r) => {
    const stored = readStoredRules(r);
    if (stored.kind !== "allocation") {
      // No list of funds to estimate from: the same rules can be met by many funds.
      const rules = stored.kind === "rules" ? stored.rules : null;
      return { ...r, kind: stored.kind, rules, ...NO_FIGURES };
    }
    if (r.builtIn) return { ...r, kind: stored.kind, rules: null };
    const f = computeModelFigures(r.allocation ?? [], sleeveFacts(r.allocation ?? [], catalog));
    return {
      ...r,
      kind: stored.kind,
      rules: null,
      expectedReturn: f.expectedReturn,
      expectedVolatility: f.expectedVolatility,
      ter: f.ter,
      estimate: { terCoverage: f.terCoverage, unclassifiedPct: f.unclassifiedPct },
    };
  });
}

const NO_FIGURES = { expectedReturn: null, expectedVolatility: null, ter: null };

function figureColumns(mix: readonly ModelMixSlice[]) {
  const f = estimateMix(mix);
  return { expectedReturn: f.expectedReturn, expectedVolatility: f.expectedVolatility, ter: f.ter };
}

// ── Reads ───────────────────────────────────────────────────────────────

// Built-ins are null-owned on purpose and shared with every user.
const visible = () =>
  ownedBy(modelPortfolios.userId, { alsoWhere: eq(modelPortfolios.builtIn, true) });

export function listModelPortfolios(): ModelPortfolio[] {
  return withEstimates(
    getDb()
      .select()
      .from(modelPortfolios)
      .where(visible())
      .orderBy(modelPortfolios.createdAt)
      .all(),
  );
}

/** A template the caller can see: a built-in, or one of their own. */
export function getModelPortfolio(id: string): ModelPortfolio | undefined {
  const row = getDb()
    .select()
    .from(modelPortfolios)
    .where(and(eq(modelPortfolios.id, id), visible()))
    .get();
  return row ? withEstimates([row])[0] : undefined;
}

// A user's own template. `builtIn = false` matters in single-owner mode, where
// the owner scope (`user_id IS NULL`) also matches the null-owned built-ins.
const ownCustom = (id: string) =>
  and(
    eq(modelPortfolios.id, id),
    ownedBy(modelPortfolios.userId),
    eq(modelPortfolios.builtIn, false),
  );

/** One of the caller's own templates, as stored (no estimate overlay); never a built-in. */
export function getOwnModelRow(id: string): ModelPortfolioRow | undefined {
  return getDb().select().from(modelPortfolios).where(ownCustom(id)).get();
}

// ── Writes ──────────────────────────────────────────────────────────────

export function createModelPortfolio(
  input: Omit<ModelPortfolioInsert, "createdAt">,
): ModelPortfolioRow {
  // A user's own template stores its figures as estimated from the mix (a
  // snapshot; reads re-estimate). The preset seeder creates built-ins with
  // their curated figures through this same path.
  const figures = input.builtIn
    ? {}
    : input.rules
      ? { ...NO_FIGURES, allocation: [] }
      : figureColumns(input.allocation);
  return (
    getDb()
      .insert(modelPortfolios)
      // Stamp ownership AFTER the input spread so a client-supplied `userId` can't
      // override the server's owner scoping. `builtIn` is sanitized at the
      // route — the seeder legitimately sets it true through this same path.
      .values({ ...input, ...figures, userId: ownerId(), createdAt: new Date().toISOString() })
      .returning()
      .get()
  );
}

/** Create one of the caller's own templates, with a server-minted id. */
export function createCustomModel(
  fields: Omit<ModelPortfolioUpdate, "rules"> & {
    name: string;
  } & (
      | { allocation: ModelMixSlice[]; rules?: undefined }
      | { rules: TargetRules; allocation?: [] }
    ),
): ModelPortfolioRow {
  return createModelPortfolio({
    ...pickEditable(fields, MODEL_PORTFOLIO_EDITABLE_FIELDS),
    name: fields.name,
    allocation: fields.allocation ?? [],
    id: randomUUID(),
    builtIn: false,
  });
}

/**
 * Update one of the caller's own templates; undefined for a built-in or someone else's. A
 * template keeps its kind: a list of funds written onto rules, or rules onto a list, would
 * leave two targets in one, so either throws {@link TargetError}.
 */
export function updateModelPortfolio(
  id: string,
  patch: ModelPortfolioUpdate,
): ModelPortfolioRow | undefined {
  const current = getOwnModelRow(id);
  if (!current) return undefined;
  const set = pickEditable(patch, MODEL_PORTFOLIO_EDITABLE_FIELDS);
  if (Object.keys(set).length === 0) return current;
  const { kind } = readStoredRules(current);
  if (kind === "unreadable" && (set.allocation || set.rules))
    throw new TargetError(UNREADABLE_TARGET);
  if (kind === "rules" && set.allocation)
    throw new TargetError("This target is made of rules, so it has no list of funds to change.");
  if (kind === "allocation" && set.rules)
    throw new TargetError("This target is a list of funds. Create a new target to use rules.");
  const figures = set.allocation ? { ...figureColumns(set.allocation), rules: null } : {};
  return getDb()
    .update(modelPortfolios)
    .set({ ...set, ...figures })
    .where(ownCustom(id))
    .returning()
    .get();
}

/** Write a stored row back exactly as it was (the change log's undo of an edit). */
export function restoreModelRow(row: ModelPortfolioRow): boolean {
  const { id, userId: _u, builtIn: _b, createdAt: _c, ...columns } = row;
  const restored = getDb()
    .update(modelPortfolios)
    // A snapshot from before the column existed had no rules.
    .set({ ...columns, rules: columns.rules ?? null })
    .where(ownCustom(id))
    .returning()
    .get();
  return restored !== undefined;
}

export function deleteModelPortfolio(id: string): void {
  getDb().delete(modelPortfolios).where(ownCustom(id)).run();
}

// ── Targets ─────────────────────────────────────────────────────────────

/** Which target: the whole plan's, or one portfolio's own. */
export type TargetScope = { scope: "plan" } | { scope: "portfolio"; bucketId: string };

/** The template a target points at now; undefined when the portfolio isn't the caller's. */
export function currentTarget(target: TargetScope): string | null | undefined {
  if (target.scope === "plan") return getPlan()?.selectedModelId ?? null;
  const b = getBucket(target.bucketId);
  return b ? (b.targetModelId ?? null) : undefined;
}

/** Thrown when a target can't be saved or set; the message is safe to show. */
export class TargetError extends Error {}

/**
 * Point a target at a template the caller can see (a built-in or their own), or
 * clear it with null. Returns the template it pointed at before.
 */
export function assignTarget(
  target: TargetScope,
  modelId: string | null,
): { before: string | null } {
  const model = modelId === null ? null : getModelPortfolio(modelId);
  if (model === undefined) throw new TargetError(`No template with id "${modelId}".`);
  if (model?.kind === "unreadable") throw new TargetError(UNREADABLE_TARGET);
  const before = currentTarget(target);
  if (before === undefined) throw new TargetError("That portfolio isn't one of yours.");
  if (target.scope === "plan") {
    upsertPlan({ markdown: getPlan()?.markdown ?? "", selectedModelId: modelId });
  } else {
    updateBucket(target.bucketId, { targetModelId: modelId });
  }
  return { before };
}

/** The targets (the plan, and portfolios by id) that point at a template. */
export function targetsUsing(modelId: string): { plan: boolean; bucketIds: string[] } {
  const plan = getPlan()?.selectedModelId === modelId;
  const bucketIds = getDb()
    .select({ id: buckets.id })
    .from(buckets)
    .where(and(eq(buckets.targetModelId, modelId), ownedBy(buckets.userId)))
    .all()
    .map((b) => b.id);
  return { plan, bucketIds };
}
