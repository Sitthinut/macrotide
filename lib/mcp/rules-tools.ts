import "server-only";
// A target made of rules, as a connected app gives and reads it: funds by code and portfolios
// by name rather than by id. `rulesForAgent` writes what `toRules` reads, so an agent can read
// a target, change one line and send the whole of it back without losing the rest.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listBuckets } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import {
  getModelPortfolio,
  getOwnModelRow,
  type ModelPortfolio,
  prepareRules,
  type SortChange,
  sortInTarget,
  TargetError,
} from "@/lib/db/queries/models";
import { getPlan } from "@/lib/db/queries/plan";
import { setTickerOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";
import {
  type FundRef,
  type HeldIdentity,
  refFor,
  refMatches,
  type TargetRules,
  type TargetRulesInput,
} from "@/lib/portfolio/target-rules";
import { requirePortfolio, resolveModel } from "./target-tools";
import { makeWriter, ok, ToolInputError, type WriteContext } from "./write-tools";

/** Run a write that may be refused, with the refusal as the agent's answer. */
export function refusable<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof TargetError) throw new ToolInputError(`${e.message} Nothing was saved.`);
    throw e;
  }
}

const pct = z.number().finite().min(0).max(100);

const fund = z
  .union([
    z.string().trim().min(1).max(200),
    z.strictObject({
      code: z.string().trim().min(1).max(200),
      portfolio: z.string().trim().min(1).optional(),
      projId: z.string().trim().min(1).max(64).optional(),
      kind: z.enum(["listed", "fund"]).optional(),
    }),
  ])
  .describe(
    "A fund or security code, or a cash account's name. Use {code, portfolio} for a cash account when two portfolios have one of that name, and {code, kind} when a stock or ETF and a Thai fund share a code.",
  );

const parts = z
  .array(
    z.strictObject({
      id: z.string().optional().describe("Keep it when sending back a part that was read."),
      name: z.string().trim().min(1).max(80),
      min: pct.optional().describe("Least it may be, as % of the whole."),
      max: pct.optional().describe("Most it may be, as % of the whole."),
      maxHolding: pct
        .optional()
        .describe("Most any one holding in it may be, as % of the whole. Cash isn't checked."),
      band: pct
        .optional()
        .describe(
          "How far each group may be from its share, in points either way. Needed with two groups or more.",
        ),
      groups: z
        .array(
          z.strictObject({
            id: z.string().optional(),
            name: z.string().trim().min(1).max(80),
            pct: pct
              .optional()
              .describe("Its share of this part, in %; the groups add up to 100. Omit for one."),
            funds: z.array(fund).max(200).optional().describe("Funds that belong in it."),
            indexes: z
              .array(z.string().trim().min(1).max(120))
              .max(20)
              .optional()
              .describe(
                "Indexes, e.g. 'S&P 500': any holding that tracks one of them exactly belongs here without being named.",
              ),
          }),
        )
        .min(1)
        .max(20),
    }),
  )
  .max(20);

export const agentRules = z
  .strictObject({
    mix: z
      .strictObject({ stocks: pct, min: pct.optional(), max: pct.optional() })
      .optional()
      .describe("Stocks in %, with a least, a most or both. The rest is bonds and cash to invest."),
    parts: parts.optional().describe("Parts of the portfolio, each with groups of funds."),
    reserve: z
      .strictObject({ min: z.number().finite().positive() })
      .optional()
      .describe("Least cash to keep marked reserved, in baht."),
    countAs: z
      .array(
        z.strictObject({
          portfolio: z.string().trim().min(1).optional(),
          holding: fund.optional(),
          stocks: pct,
        }),
      )
      .max(500)
      .optional()
      .describe(
        'How much counts as stocks where the asset class can\'t say. `holding` alone: a mixed fund, gold and the like. `portfolio` alone: a portfolio marked "no target" (left out of the mix otherwise). Both: a holding marked "no target" there.',
      ),
    outside: z.array(fund).max(500).optional().describe("Holdings that are not in a group."),
  })
  .describe(
    "A target made of rules. Give every rule: this replaces all of them. Only limits the user stated.",
  );
type AgentRules = z.infer<typeof agentRules>;

/** The user's portfolio by id or name; an error when several share the name. */
function onePortfolio(ref: string) {
  const found = requirePortfolio(ref);
  const same = listBuckets().filter((b) => b.name.toLowerCase() === found.name.toLowerCase());
  if (same.length > 1 && found.id.toLowerCase() !== ref.trim().toLowerCase())
    throw new ToolInputError(
      `More than one portfolio is called "${found.name}". Give its id: ${same.map((b) => b.id).join(", ")}.`,
    );
  return found;
}

/** Every fund, stock or account the rules name. */
const refsOf = (r: TargetRules): FundRef[] => [
  ...r.parts.flatMap((p) => p.groups.flatMap((g) => g.funds)),
  ...r.outside,
  ...r.countAs.flatMap((c) => c.fund ?? []),
];

/** An agent's rules, ready to store. Call inside {@link refusable}. */
export function toRules(given: AgentRules, previous?: TargetRules | null): TargetRules {
  const ref = (f: z.infer<typeof fund>): FundRef => {
    if (typeof f === "string") return { code: f };
    const { portfolio, ...own } = f;
    if (!portfolio) return own;
    // Only a cash account is a portfolio's own; a fund is the same one wherever it is held.
    const bucketId = onePortfolio(portfolio).id;
    const account = { code: f.code, bucketId };
    const known =
      listHoldings(bucketId).some((h) => refMatches(account, h)) ||
      (previous ? refsOf(previous) : []).some(
        (p) => p.bucketId === bucketId && tickerKey(p.code) === tickerKey(f.code),
      );
    return known ? account : refFor(findHeld(f.code, bucketId));
  };
  return prepareRules(
    {
      mix: given.mix,
      reserve: given.reserve,
      parts: given.parts?.map((p) => ({
        ...p,
        groups: p.groups.map((g) => ({ ...g, funds: g.funds?.map(ref) })),
      })),
      countAs: given.countAs?.map((c) => ({
        stocks: c.stocks,
        ...(c.portfolio ? { portfolioId: onePortfolio(c.portfolio).id } : {}),
        ...(c.holding ? { fund: ref(c.holding) } : {}),
      })),
      outside: given.outside?.map(ref),
    } satisfies TargetRulesInput,
    previous,
  );
}

/** Stored rules as an agent reads them, and may send back. */
export function rulesForAgent(r: TargetRules): AgentRules {
  const buckets = listBuckets();
  const portfolio = (id: string) => {
    const b = buckets.find((x) => x.id === id);
    if (!b) return undefined;
    const sameName = buckets.filter((x) => x.name.toLowerCase() === b.name.toLowerCase());
    return sameName.length > 1 ? b.id : b.name;
  };
  const refs = refsOf(r);
  const ref = (f: FundRef) => {
    if (f.bucketId) return { code: f.code, portfolio: portfolio(f.bucketId) ?? f.bucketId };
    // The fund's own id only when the code alone could mean another one here.
    const shared = refs.some(
      (x) =>
        tickerKey(x.code) === tickerKey(f.code) &&
        (x.bucketId || x.projId !== f.projId || x.kind !== f.kind),
    );
    return shared ? { code: f.code, projId: f.projId, kind: f.kind } : f.code;
  };
  /** A cash account whose portfolio was deleted names nothing now. */
  const live = (f: FundRef) => !f.bucketId || portfolio(f.bucketId) != null;
  return {
    ...(r.mix ? { mix: r.mix } : {}),
    ...(r.parts.length > 0
      ? {
          parts: r.parts.map((p) => ({
            ...p,
            groups: p.groups.map((g) => ({ ...g, funds: g.funds.filter(live).map(ref) })),
          })),
        }
      : {}),
    ...(r.reserve ? { reserve: r.reserve } : {}),
    ...(r.countAs.length > 0
      ? {
          countAs: r.countAs.flatMap((c) => {
            const name = c.portfolioId ? portfolio(c.portfolioId) : undefined;
            if (c.portfolioId && !name) return [];
            return [
              {
                ...(name ? { portfolio: name } : {}),
                ...(c.fund ? { holding: ref(c.fund) } : {}),
                stocks: c.stocks,
              },
            ];
          }),
        }
      : {}),
    ...(r.outside.length > 0 ? { outside: r.outside.filter(live).map(ref) } : {}),
  };
}

/** The template to sort in: the one named, else the one a portfolio or the plan points at. */
function sortedTemplate(ref: string | undefined): ModelPortfolio {
  const selected = getPlan()?.selectedModelId;
  const found = ref ? resolveModel(ref) : selected ? getModelPortfolio(selected) : undefined;
  if (!found)
    throw new ToolInputError("The plan has no target. Name one with `model` (read_target_models).");
  if (found.kind === "allocation")
    throw new ToolInputError(
      `"${found.name}" is a list of funds, so there is nothing to sort. Edit its mix with edit_target_model.`,
    );
  return found;
}

/** The one group `ref` names: an id, "Part / Group", a group, or a part with a single group. */
function groupId(r: TargetRules, ref: string): string {
  const q = ref.trim().toLowerCase();
  const all = r.parts.flatMap((p) =>
    p.groups.map((g) => ({
      id: g.id,
      names: [g.id, `${p.name} / ${g.name}`, g.name, ...(p.groups.length === 1 ? [p.name] : [])],
    })),
  );
  for (const at of [0, 1, 2, 3]) {
    const found = all.filter((g) => g.names[at]?.toLowerCase() === q);
    if (found.length === 1) return found[0].id;
  }
  const names = all.map((g) => `"${g.names[1]}"`).join(", ") || "none";
  throw new ToolInputError(`No single group matches "${ref}". The groups are: ${names}.`);
}

/** One holding, or one whole "no target" portfolio, and what the user said about it. */
const sortItem = z.strictObject({
  holding: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "The holding's code, or a cash account's name. Omit for a whole \"no target\" portfolio.",
    ),
  portfolio: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Its portfolio (name or id). Needed for what is marked "no target", and when a code or an account name is in several.',
    ),
  group: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe('A group\'s id or name, or "Part / Group". null: not in a group.'),
  stocks: pct
    .nullable()
    .optional()
    .describe("How much of it is stocks, in %. null: take back what was said."),
});

/** One sort as the target stores it, with what it did in words. */
function readSort(rules: TargetRules, item: z.infer<typeof sortItem>) {
  const { holding, portfolio, group, stocks } = item;
  const bucket = portfolio === undefined ? null : onePortfolio(portfolio);
  const held = holding === undefined ? null : findHeld(holding, bucket?.id);
  if (!held && !bucket) throw new ToolInputError("Give `holding`, `portfolio` or both.");
  const what = held ? held.ticker : `the "${bucket?.name}" portfolio`;
  if (group === undefined && stocks === undefined)
    throw new ToolInputError(`Give \`group\`, \`stocks\` or both for ${what}.`);
  if (!held && group !== undefined)
    throw new ToolInputError("Only a holding goes in a group; give `holding`.");
  if (!held && !bucket?.noTarget)
    throw new ToolInputError(
      `"${bucket?.name}" isn't marked "no target", so its holdings count by what they are.`,
    );
  const home = held ? listBuckets().find((b) => b.id === held.bucketId) : bucket;
  const marked = held && (home?.noTarget || held.noTarget);
  if (marked && group !== undefined)
    throw new ToolInputError(
      `${held.ticker} is marked "no target", so it is in no group already. Give \`stocks\` alone.`,
    );
  if (held && home?.noTarget)
    throw new ToolInputError(
      `The whole "${home.name}" portfolio is marked "no target". Omit \`holding\` to say how the portfolio counts.`,
    );
  if (held && !marked && stocks != null && held.assetClass === "cash")
    throw new ToolInputError(`${held.ticker} is cash, so none of it counts as stocks.`);

  const fund = held ? refFor(held) : undefined;
  const portfolioId = !held || held.noTarget ? home?.id : undefined;
  const change: SortChange = {
    ...(group !== undefined && fund
      ? { place: { fund, groupId: group === null ? null : groupId(rules, group) } }
      : {}),
    ...(stocks !== undefined
      ? { count: { ...(portfolioId ? { portfolioId } : {}), fund, stocks } }
      : {}),
  };
  const said = [
    ...(group === undefined
      ? []
      : [group === null ? "not in a group" : `in ${groupName(rules, groupId(rules, group))}`]),
    ...(stocks === undefined
      ? []
      : [stocks === null ? "with no stocks share of its own" : `as ${stocks}% stocks`]),
  ].join(", ");
  return { what, said, change, key: JSON.stringify([portfolioId, fund]) };
}

/** Names in a change's one-line summary, before "and N more". */
const SUMMARY_NAMES = 8;

/** "A, B: not in a group; C: as 60% stocks", so nine alike read as one thing. */
function sortsInWords(sorts: readonly { what: string; said: string }[]): string {
  if (sorts.length === 1) return sorts[0].said;
  const alike = new Map<string, string[]>();
  for (const { what, said } of sorts) alike.set(said, [...(alike.get(said) ?? []), what]);
  return [...alike]
    .map(([said, names]) => {
      const more = names.length - SUMMARY_NAMES;
      const shown = more > 0 ? [...names.slice(0, SUMMARY_NAMES), `and ${more} more`] : names;
      return `${shown.join(", ")}: ${said}`;
    })
    .join("; ");
}

/** sort_target_holdings: it changes a target the user has, so it needs `macrotide:edit`. */
export function registerSortTool(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);
  server.registerTool(
    "sort_target_holdings",
    {
      title: "Sort holdings in a target",
      description:
        "For a target made of rules: say which group each holding belongs to (`group`), how much " +
        "of it counts as stocks (`stocks`), or both. Send every holding the user settled in one " +
        "call: it is saved as one change, or not at all. read_portfolio lists the holdings to " +
        "sort, sometimes with a group that seems to fit. Only on the user's word: never pick a " +
        "group or a share for them, or to make the target look met. A portfolio or holding " +
        'marked "no target" belongs to no group, and is left out of the stocks share unless ' +
        "`stocks` says how it counts. Nothing is bought or sold and no limit changes. Applies " +
        "immediately; the user can undo it.",
      inputSchema: z.object({
        sorts: z.array(sortItem).min(1).max(100).describe("One for each holding or portfolio."),
        model: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("The target's id or exact name. Omit for the plan's target."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ sorts, model }) =>
      write(
        "sort_target_holdings",
        { sorts, model },
        (step) => {
          const target = sortedTemplate(model);
          const before = getOwnModelRow(target.id);
          const { rules } = target;
          if (!before || !rules) throw new ToolInputError(`"${target.name}" can't be changed.`);

          // Every one is read before any is saved, and a refusal undoes the whole call.
          const read = sorts.map((item) => readSort(rules, item));
          const twice = read.find((r, i) => read.findIndex((o) => o.key === r.key) !== i);
          if (twice) throw new ToolInputError(`${twice.what} is given twice. Nothing was saved.`);
          step.editing(1);
          let after: ReturnType<typeof sortInTarget>;
          for (const { change } of read) after = refusable(() => sortInTarget(target.id, change));
          if (!after) throw new ToolInputError(`"${target.name}" can't be changed.`);

          const what = read.length === 1 ? read[0].what : `${read.length} holdings`;
          const summary = `Sorted ${what} in the target "${target.name}": ${sortsInWords(read)}`;
          const changeId = step.log(summary, { kind: "model_edit", before, after });
          return ok(`${summary}.`, {
            id: after.id,
            changeId,
            rules: after.rules ? rulesForAgent(after.rules) : null,
          });
        },
        true,
      ),
  );
}

const groupName = (r: TargetRules, id: string) =>
  r.parts.flatMap((p) => p.groups.flatMap((g) => (g.id === id ? `${p.name} / ${g.name}` : [])))[0];

/** The fund or account `ref` names among the user's holdings; an error when it isn't one. */
function findHeld(ref: string, bucketId: string | undefined) {
  const all = listHoldings(bucketId);
  const called = (code: string) => all.filter((h) => tickerKey(h.ticker) === tickerKey(code));
  const exact = called(ref);
  // A Thai stock is given by its plain code and held under its ticker.
  const found = exact.length > 0 ? exact : called(setTickerOf(ref));
  if (found.length === 0)
    throw new ToolInputError(`No holding matches "${ref}"${bucketId ? " there" : ""}.`);
  const key = (h: HeldIdentity) => JSON.stringify(refFor(h));
  if (new Set(found.map(key)).size > 1)
    throw new ToolInputError(
      `More than one holding is called "${ref}". Give \`portfolio\`, or ask the user to sort it in Macrotide.`,
    );
  // One fund in several portfolios is sorted once; a mark is each portfolio's own.
  const marks = new Set(found.map((h) => h.noTarget));
  if (marks.size > 1)
    throw new ToolInputError(
      `"${ref}" is marked "no target" in one portfolio and not in another. Give \`portfolio\`.`,
    );
  return found[0];
}
