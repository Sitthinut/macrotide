// Accept path for the Advisor's template proposal card: save the user's own
// template (new, or an edit of one of theirs) and optionally make it the plan's
// or a portfolio's target, in one transaction.
import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { getModelPortfolio, TargetError } from "@/lib/db/queries/models";
import { applyTargetProposal, targetProposalBody } from "@/lib/portfolio/apply-target-proposal";

export async function POST(req: Request) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  const parsed = targetProposalBody.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation_failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  return withDb(() => {
    try {
      const saved = applyTargetProposal(parsed.data);
      return NextResponse.json(getModelPortfolio(saved.id) ?? saved);
    } catch (e) {
      if (e instanceof TargetError) {
        return NextResponse.json({ error: "refused", message: e.message }, { status: 409 });
      }
      throw e;
    }
  });
}
