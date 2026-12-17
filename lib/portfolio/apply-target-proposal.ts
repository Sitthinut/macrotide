import "server-only";
// Server-side save for a template change: create or update one of the user's
// own templates from a mix, and optionally make it a target. The Advisor's
// `propose_target_model` only drafts the change; this runs when the user
// accepts the card (POST /api/targets/apply). Reads and writes go through the
// per-user scoped queries, so a built-in or another user's template or
// portfolio is never touched.
import { z } from "zod";
import { getAppDb } from "@/lib/db/context";
import { listBuckets } from "@/lib/db/queries/buckets";
import {
  allocationList,
  assignTarget,
  createCustomModel,
  getModelPortfolio,
  getOwnModelRow,
  type ModelPortfolioRow,
  type ModelPortfolioUpdate,
  normalizeMix,
  TargetError,
  type TargetScope,
  updateModelPortfolio,
} from "@/lib/db/queries/models";

const id = z.string().trim().min(1).max(100);

export const targetProposalBody = z.object({
  /** One of the user's own templates to update; omitted = create a new one. */
  modelId: id.optional(),
  /** A template (built-in or own) whose description a new template copies. */
  basedOn: id.optional(),
  name: z.string().trim().min(1).max(200),
  tagline: z.string().trim().max(500).nullish(),
  allocation: allocationList,
  /** Make it the plan's target, a portfolio's, or neither. */
  target: z.union([z.literal("plan"), z.object({ portfolioId: id })]).nullish(),
});
export type TargetProposalInput = z.infer<typeof targetProposalBody>;

/** The description fields a template copied from another one carries over. */
export function describedLike(basedOn: string | undefined): ModelPortfolioUpdate {
  const src = basedOn ? getModelPortfolio(basedOn) : undefined;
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

export function targetScopeOf(target: TargetProposalInput["target"]): TargetScope | null {
  if (!target) return null;
  if (target === "plan") return { scope: "plan" };
  const bucket = listBuckets().find((b) => b.id === target.portfolioId);
  if (!bucket) throw new TargetError("That portfolio isn't one of yours.");
  return { scope: "portfolio", bucketId: bucket.id };
}

/** Save the template and set the target in one transaction. Throws TargetError. */
export function applyTargetProposal(input: TargetProposalInput): ModelPortfolioRow {
  return getAppDb().transaction(() => {
    const allocation = normalizeMix(input.allocation);
    let saved: ModelPortfolioRow | undefined;
    if (input.modelId) {
      if (!getOwnModelRow(input.modelId)) {
        throw new TargetError("Only your own templates can be edited. Save it as a new one.");
      }
      saved = updateModelPortfolio(input.modelId, {
        name: input.name,
        allocation,
        ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
      });
    } else {
      saved = createCustomModel({
        ...describedLike(input.basedOn),
        ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
        name: input.name,
        allocation,
      });
    }
    if (!saved) throw new TargetError("That template couldn't be saved.");
    const scope = targetScopeOf(input.target);
    if (scope) assignTarget(scope, saved.id);
    return saved;
  });
}
