// Estimate a mix's return, volatility and fee without saving anything: the
// template editor's live preview. The sleeves need not add up to 100% yet.
import { NextResponse } from "next/server";
import { z } from "zod";
import { withDb } from "@/lib/api/with-db";
import { allocationSlice, estimateMix, normalizeMix } from "@/lib/db/queries/models";

const body = z.object({ allocation: z.array(allocationSlice).max(100) });

export async function POST(req: Request) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  const parsed = body.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation_failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  return withDb(() => NextResponse.json(estimateMix(normalizeMix(parsed.data.allocation))));
}
