import "server-only";
// The MCP tools for targets: the templates (model portfolios) a portfolio's
// drift and health are measured against. Reading them needs `macrotide:read`;
// creating one of the caller's own templates is additive (`macrotide:write`);
// editing a template, pointing a target at a different one and marking something
// "no target" change what the user already has or how it is measured, so they need
// `macrotide:edit`. Built-in templates are
// shared by every user and never change here: an agent copies one instead.
// Every change goes through `makeWriter` and is undoable (lib/mcp/changes.ts).
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Bucket, listBuckets, updateBucket } from "@/lib/db/queries/buckets";
import { listHoldings, setHoldingNoTarget } from "@/lib/db/queries/holdings";
import {
  assignTarget,
  createCustomModel,
  currentTarget,
  getModelPortfolio,
  getOwnModelRow,
  listModelPortfolios,
  type ModelPortfolio,
  type ModelPortfolioUpdate,
  normalizeMix,
  prepareRules,
  SLEEVE_ASSET_CLASSES,
  TargetError,
  type TargetScope,
  updateModelPortfolio,
} from "@/lib/db/queries/models";
import { getPlan } from "@/lib/db/queries/plan";
import { tickerKey } from "@/lib/market/sources";
import { isMixComplete, MIX_TOTAL_TOLERANCE, mixTotal } from "@/lib/portfolio/model-figures";
import { UNREADABLE_TARGET } from "@/lib/portfolio/target-rules";
import { holdingMarkKey, mixLabel, rulesLabel } from "./changes";
import { agentRules, refusable, registerSortTool, rulesForAgent, toRules } from "./rules-tools";
import { makeWriter, ok, resolvePortfolio, ToolInputError, type WriteContext } from "./write-tools";

/** The description fields a template copied from another one carries over. */
function describedLike(
  src: ModelPortfolio | null,
): Omit<ModelPortfolioUpdate, "allocation" | "rules"> {
  if (!src) return {};
  return {
    tagline: src.tagline,
    blurb: src.blurb,
    horizon: src.horizon,
    risk: src.risk,
    pros: src.pros,
    cons: src.cons,
  };
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const sleeve = z.object({
  ticker: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe(
      "The fund or security code this sleeve holds (find_funds, find_us_securities). Drift matches holdings by this code.",
    ),
  label: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Display name, e.g. 'Global equity'. Defaults to the ticker."),
  pct: z.number().finite().min(0).max(100).describe("Share of the template, in %."),
  assetClass: z
    .enum(SLEEVE_ASSET_CLASSES)
    .optional()
    .describe("Only for a sleeve the catalog can't classify (no ticker, or an unknown one)."),
});

const mixSchema = z.array(sleeve).min(1).max(100).describe("The sleeves, adding up to 100%.");

function toMix(given: z.infer<typeof sleeve>[]) {
  const missing = given.find((s) => !s.ticker && !s.label);
  if (missing) throw new ToolInputError("Each sleeve needs a ticker or a label.");
  if (!isMixComplete(given)) {
    throw new ToolInputError(
      `The sleeves add up to ${Number(mixTotal(given).toFixed(2))}%; they must add up to 100% (within ${MIX_TOTAL_TOLERANCE}). Nothing was saved.`,
    );
  }
  return normalizeMix(
    given.map((s) => ({
      label: s.label ?? (s.ticker as string),
      pct: s.pct,
      ticker: s.ticker,
      assetClass: s.assetClass,
    })),
  );
}

/** Resolve a template the caller can see, by id then by exact name (case ignored). */
export function resolveModel(ref: string): ModelPortfolio {
  const q = ref.trim().toLowerCase();
  const all = listModelPortfolios();
  const byId = all.find((m) => m.id.toLowerCase() === q);
  if (byId) return byId;
  const named = all.filter((m) => m.name.toLowerCase() === q);
  if (named.length === 1) return named[0];
  throw new ToolInputError(
    named.length > 1
      ? `More than one template is named "${ref}". Pass its id (read_target_models).`
      : `No template matches "${ref}". Use read_target_models for ids and names.`,
  );
}

/** What a template is made of, in one line: its sleeves, or its rules. */
function contentLabel(m: ModelPortfolio): string {
  if (m.kind === "unreadable") return UNREADABLE_TARGET;
  return m.kind === "rules" ? `rules: ${rulesLabel(m)}` : mixLabel(m.allocation);
}

function figuresText(m: ModelPortfolio | undefined): string {
  if (!m) return "";
  // Many funds can meet the same rules, so there is no one return or fee to estimate.
  if (m.kind !== "allocation") return "";
  const ter = m.ter == null ? "fee unknown" : `fee ${m.ter.toFixed(2)}%`;
  return `Estimated return ${m.expectedReturn ?? 0}% a year, volatility ${m.expectedVolatility ?? 0}%, ${ter}.`;
}

function figuresData(m: ModelPortfolio | undefined) {
  if (m?.kind !== "allocation") return null;
  return {
    expectedReturn: m.expectedReturn,
    expectedVolatility: m.expectedVolatility,
    ter: m.ter,
    ...(m.estimate ? { estimated: true, ...m.estimate } : { estimated: false }),
  };
}

/** The portfolio `ref` names, or an error listing the user's portfolios. */
export function requirePortfolio(ref: string): Bucket {
  const buckets = listBuckets();
  const bucket = resolvePortfolio(buckets, ref);
  if (bucket) return bucket;
  const names = buckets.map((b) => `"${b.name}"`).join(", ") || "none yet";
  throw new ToolInputError(
    `No single portfolio matches "${ref}". The user's portfolios are: ${names}.`,
  );
}

/** read_target_models: built-in templates plus the caller's own, with the targets using each. */
export function registerTargetReadTool(
  server: McpServer,
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>,
  render: (
    output: Record<string, unknown>,
    detail: "summary" | "full" | undefined,
    summary: string,
    next: string[],
  ) => ToolResult,
  errorResult: (e: unknown) => ToolResult,
): void {
  const detailSchema = z
    .enum(["summary", "full"])
    .optional()
    .describe("'summary' (default): compact text. 'full': every field and id as structured data.");
  server.registerTool(
    "read_target_models",
    {
      title: "Read target templates",
      description:
        "List the templates (model portfolios) a target can point at: the built-in library and " +
        "the user's own. Each has an id, its sleeves (ticker, label, %), and its expected return, " +
        "volatility and blended fee. The user's own templates have figures estimated from the mix " +
        "with long-run per-asset-class assumptions; built-ins carry curated figures. A template " +
        "of the kind 'rules' has `rules` instead of a mix, and no figures: an overall stocks share, " +
        "parts with groups any fitting fund can fill, limits, and a cash reserve. Also says " +
        "which targets use each template: the plan's (the whole book) and each portfolio's own. " +
        '`withoutTarget` lists what the user marked "no target"; such a portfolio\'s own target is kept ' +
        "but ignored.",
      inputSchema: z.object({ detail: detailSchema }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ detail }) => {
      try {
        return await inCtx(() => {
          const plan = getPlan()?.selectedModelId ?? null;
          const buckets = listBuckets();
          const withoutTarget = {
            portfolios: buckets.filter((b) => b.noTarget).map((b) => b.name),
            holdings: listHoldings()
              .filter((h) => h.noTarget && h.quoteSource !== "cash")
              .map((h) => ({
                ticker: h.ticker,
                portfolio: buckets.find((b) => b.id === h.bucketId)?.name ?? null,
              })),
          };
          const stored = listModelPortfolios();
          const labels = new Map(stored.map((m) => [m.id, contentLabel(m)]));
          const models = stored.map((m) => ({
            id: m.id,
            name: m.name,
            builtIn: m.builtIn,
            tagline: m.tagline,
            ...(m.kind === "allocation" ? {} : { kind: m.kind }),
            ...(m.rules ? { rules: rulesForAgent(m.rules) } : {}),
            mix: (m.allocation ?? []).map((s) => ({
              label: s.label,
              pct: s.pct,
              ticker: s.ticker ?? null,
              assetClass: s.assetClass ?? null,
            })),
            figures: figuresData(m),
            targetOf: [
              ...(plan === m.id ? ["plan"] : []),
              ...buckets.filter((b) => b.targetModelId === m.id).map((b) => b.name),
            ],
          }));
          const lines = models.map((m) => {
            const tags = [
              m.builtIn ? "built-in" : "yours",
              ...m.targetOf.map((t) =>
                t === "plan"
                  ? "target of the plan"
                  : `target of "${t}"${withoutTarget.portfolios.includes(t) ? ', ignored while it is marked "no target"' : ""}`,
              ),
            ];
            const f = m.figures;
            const fig = f
              ? `return ${f.expectedReturn ?? "?"}%, vol ${f.expectedVolatility ?? "?"}%, fee ${f.ter == null ? "unknown" : `${f.ter}%`}${f.estimated ? " (estimated)" : ""}`
              : "";
            return `- ${m.name} [${m.id}] (${tags.join(", ")}): ${m.kind ? labels.get(m.id) : mixLabel(m.mix)}. ${fig}`.trimEnd();
          });
          const markedNames = [
            ...withoutTarget.portfolios.map((n) => `the "${n}" portfolio`),
            ...withoutTarget.holdings.map((h) => `${h.ticker} in "${h.portfolio}"`),
          ];
          const summary = [
            `${models.length} templates.`,
            ...lines,
            ...(markedNames.length > 0 ? [`Marked "no target": ${markedNames.join(", ")}.`] : []),
          ].join("\n");
          return render({ models, withoutTarget }, detail, summary, [
            "set_target to point the plan or a portfolio at a template",
            "create_target_model to make the user's own from a mix or a copy",
          ]);
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}

/** Settings edits apply a value, so a repeat leaves the same state: skip the retry check. */
const IDEMPOTENT = true;

/** create_target_model: it only adds, so it needs `macrotide:write`. */
export function registerTargetWriteTools(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);
  server.registerTool(
    "create_target_model",
    {
      title: "Create a target template",
      description:
        "Create one of the user's own templates (model portfolios) from a mix of sleeves, from " +
        "`rules`, or as a copy of an existing template (`basedOn`, a built-in or theirs) with an " +
        "optional new mix or rules. Use a mix when the target is exact funds, and rules when any " +
        "fitting fund will do or the user gave ranges and limits. Expected return, volatility and " +
        "fee are estimated from a mix; rules have none. It doesn't become a " +
        "target until set_target points one at it. Read the templates first (read_target_models). " +
        "Applies immediately; the user can undo it.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(200).describe("The template's name."),
        tagline: z.string().trim().max(500).optional().describe("One-line description."),
        basedOn: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Id or exact name of a template to copy (its description, and its mix or rules when neither is given).",
          ),
        mix: mixSchema.optional(),
        rules: agentRules.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ name, tagline, basedOn, mix, rules }) =>
      write("create_target_model", { name, tagline, basedOn, mix, rules }, (step) => {
        if (mix && rules) throw new ToolInputError("Give `mix` or `rules`, not both.");
        const base = basedOn ? resolveModel(basedOn) : null;
        if (!base && !mix && !rules)
          throw new ToolInputError("Give `mix` or `rules`, or `basedOn` to copy a template.");
        if (base?.kind === "unreadable" && !mix && !rules)
          throw new ToolInputError(UNREADABLE_TARGET);
        const fields = {
          ...describedLike(base),
          ...(tagline !== undefined ? { tagline } : {}),
          name,
        };
        const copied = mix ? null : base?.rules;
        const row = refusable(() =>
          rules || copied
            ? createCustomModel({
                ...fields,
                rules: rules ? toRules(rules) : prepareRules(copied ?? {}, copied),
              })
            : createCustomModel({
                ...fields,
                allocation: mix ? toMix(mix) : (base?.allocation ?? []),
              }),
        );
        const read = getModelPortfolio(row.id);
        const summary = `Created the template "${row.name}": ${read ? contentLabel(read) : ""}`;
        const changeId = step.log(summary, { kind: "model", model: row });
        return ok(`${summary}. ${figuresText(read)}`.trimEnd(), {
          id: row.id,
          changeId,
          figures: figuresData(read),
        });
      }),
  );
}

/** The non-cash holding `ref` names in `bucket`, or an error saying what is there. */
function requireHolding(bucket: Bucket, ref: string) {
  const all = listHoldings(bucket.id);
  const matches = all.filter((h) => tickerKey(h.ticker) === tickerKey(ref));
  if (matches.length === 0) {
    const codes = all.map((h) => h.ticker).join(", ") || "none yet";
    throw new ToolInputError(`"${bucket.name}" doesn't hold "${ref}". It holds: ${codes}.`);
  }
  if (matches.length > 1) {
    throw new ToolInputError(
      `More than one fund in "${bucket.name}" has the code "${ref}". Ask the user to set this in macrotide.`,
    );
  }
  if (matches[0].quoteSource === "cash") {
    throw new ToolInputError(
      `${matches[0].ticker} is a cash account, which can't be marked "no target". When the user wants it kept out of the target, set its role to reserved with set_cash_purpose.`,
    );
  }
  return matches[0];
}

/** edit_target_model, sort_target_holdings, set_no_target and set_target: they change what exists, so they need
 * `macrotide:edit`. */
export function registerTargetEditTools(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);
  registerSortTool(server, w);

  server.registerTool(
    "edit_target_model",
    {
      title: "Edit a target template",
      description:
        "Change one of the user's own templates: its name, tagline or mix (the whole list of " +
        "sleeves, adding up to 100%). Its figures are re-estimated from the new mix, and every " +
        "target using it measures drift against the new mix. A template made of `rules` takes the " +
        "whole of its rules instead: read them (read_target_models, detail='full'), change only " +
        "what the user asked and send all of them back. To only say where a holding belongs, use " +
        "sort_target_holdings. A template keeps its kind. Built-in templates are read-only: " +
        "copy one with create_target_model (basedOn) instead. Applies immediately; the user can " +
        "undo it.",
      inputSchema: z.object({
        model: z
          .string()
          .trim()
          .min(1)
          .describe("The template's id or exact name (read_target_models)."),
        name: z.string().trim().min(1).max(200).optional(),
        tagline: z.string().trim().max(500).nullable().optional(),
        mix: mixSchema.optional(),
        rules: agentRules.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ model, name, tagline, mix, rules }) =>
      write(
        "edit_target_model",
        { model, name, tagline, mix, rules },
        (step) => {
          const found = resolveModel(model);
          const before = getOwnModelRow(found.id);
          if (!before) {
            throw new ToolInputError(
              `"${found.name}" is a built-in template, which is read-only. Copy it with create_target_model (basedOn: "${found.id}") and edit the copy.`,
            );
          }
          const patch: ModelPortfolioUpdate = {};
          if (name !== undefined) patch.name = name;
          if (tagline !== undefined) patch.tagline = tagline || null;
          if (mix !== undefined) patch.allocation = toMix(mix);
          if (rules !== undefined) patch.rules = refusable(() => toRules(rules, found.rules));
          if (Object.keys(patch).length === 0) {
            throw new ToolInputError(
              "This edit changes nothing; give a name, tagline, mix or rules.",
            );
          }
          step.editing(1);
          const after = refusable(() => updateModelPortfolio(before.id, patch));
          if (!after) throw new ToolInputError(`No template of yours matches "${model}".`);
          const read = getModelPortfolio(after.id);
          const summary = `Edited the template "${before.name}"${(mix || rules) && read ? `: ${contentLabel(read)}` : ""}`;
          const changeId = step.log(summary, { kind: "model_edit", before, after });
          return ok(`${summary}. ${figuresText(read)}`.trimEnd(), {
            id: after.id,
            changeId,
            figures: figuresData(read),
          });
        },
        IDEMPOTENT,
      ),
  );

  server.registerTool(
    "set_no_target",
    {
      title: "Mark as no target",
      description:
        'Mark a whole portfolio, or one holding in it, "no target", or clear that mark. Drift and ' +
        "rebalancing then leave it out and measure the rest; totals, mix, fees and returns still " +
        "count it. People may call this fixed, locked, or run by someone else. It isn't how to " +
        "remove a target: that is set_target with null. Only on the user's word: call this when " +
        "the user says something has no target to follow, or has one again, never to make drift " +
        "look better. Not for cash: a cash account is set aside with set_cash_purpose. Applies " +
        "immediately; the user can undo it.",
      inputSchema: z.object({
        portfolio: z
          .string()
          .trim()
          .min(1)
          .describe("The portfolio's name or id (read_portfolio)."),
        holding: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("A holding's code in that portfolio. Omit to mark the whole portfolio."),
        noTarget: z
          .boolean()
          .describe("true: left out of the target. false: counts toward the target again."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ portfolio, holding, noTarget }) =>
      write(
        "set_no_target",
        { portfolio, holding, noTarget },
        (step) => {
          const bucket = requirePortfolio(portfolio);
          const held = holding === undefined ? null : requireHolding(bucket, holding);
          const label = held
            ? `${held.ticker} in "${bucket.name}"`
            : `the "${bucket.name}" portfolio`;
          if (held && bucket.noTarget) {
            throw new ToolInputError(
              `The whole "${bucket.name}" portfolio is marked "no target", which covers ${held.ticker}. Clear the portfolio's mark first to mark single holdings.`,
            );
          }
          if ((held ?? bucket).noTarget === noTarget) {
            throw new ToolInputError(
              noTarget
                ? `${label} is marked "no target" already; nothing changed.`
                : `${label} isn't marked "no target"; nothing changed.`,
            );
          }
          if (held) setHoldingNoTarget(held.id, noTarget);
          else updateBucket(bucket.id, { noTarget });
          const summary = noTarget
            ? `Marked ${label} "no target"`
            : `Cleared the "no target" mark on ${label}`;
          const changeId = step.log(summary, {
            kind: "no_target",
            bucketId: bucket.id,
            holdingKey: held ? holdingMarkKey(held) : null,
            label: held ? `${held.ticker} in ${bucket.name}` : bucket.name,
            after: noTarget,
          });
          return ok(`${summary}.`, {
            portfolio: bucket.name,
            holding: held?.ticker ?? null,
            noTarget,
            changeId,
          });
        },
        IDEMPOTENT,
      ),
  );

  server.registerTool(
    "set_target",
    {
      title: "Set a target",
      description:
        "Point a target at a template (a built-in or the user's own), or clear it with null. " +
        "Without `portfolio` this sets the plan's target, which the whole book is measured " +
        "against; with one, that portfolio's own target. Drift and health then measure against " +
        "it. Applies immediately; the user can undo it.",
      inputSchema: z.object({
        model: z
          .string()
          .trim()
          .min(1)
          .nullable()
          .describe("The template's id or exact name (read_target_models), or null to clear."),
        portfolio: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("A portfolio's name or id (read_portfolio). Omit for the plan's target."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ model, portfolio }) =>
      write(
        "set_target",
        { model, portfolio },
        (step) => {
          let scope: TargetScope = { scope: "plan" };
          let targetLabel = "your plan";
          let ignored = false;
          if (portfolio !== undefined) {
            const bucket = requirePortfolio(portfolio);
            scope = { scope: "portfolio", bucketId: bucket.id };
            targetLabel = `"${bucket.name}"`;
            ignored = bucket.noTarget;
          }
          const chosen = model === null ? null : resolveModel(model);
          const before = currentTarget(scope) ?? null;
          const after = chosen?.id ?? null;
          if (before === after) {
            throw new ToolInputError(
              after === null
                ? `${targetLabel} has no target already; nothing changed.`
                : `"${chosen?.name}" is already the target for ${targetLabel}; nothing changed.`,
            );
          }
          if (before !== null) step.editing(1);
          try {
            assignTarget(scope, after);
          } catch (e) {
            if (e instanceof TargetError) throw new ToolInputError(e.message);
            throw e;
          }
          const beforeName = before ? (getModelPortfolio(before)?.name ?? before) : null;
          const afterName = chosen?.name ?? null;
          const summary = afterName
            ? `Set the target for ${targetLabel} to "${afterName}"`
            : `Cleared the target for ${targetLabel}`;
          const changeId = step.log(summary, {
            kind: "target",
            target: scope,
            targetLabel: targetLabel.replace(/^"|"$/g, ""),
            before,
            after,
            beforeName,
            afterName,
          });
          // The mark wins over any target, so say that this one has no effect yet.
          const note =
            ignored && after !== null
              ? ` ${targetLabel} is marked "no target", so this target is ignored until that mark is cleared.`
              : "";
          return ok(`${summary}${beforeName ? ` (was "${beforeName}")` : ""}.${note}`, {
            target: scope.scope === "plan" ? "plan" : targetLabel.replace(/^"|"$/g, ""),
            model: after,
            previous: before,
            ...(note ? { ignoredWhileNoTarget: true } : {}),
            changeId,
          });
        },
        IDEMPOTENT,
      ),
  );
}
