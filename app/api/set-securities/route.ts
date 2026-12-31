// GET /api/set-securities?query=PTT — stocks, REITs, ETFs and depositary receipts listed
// on the Stock Exchange of Thailand, for the symbol picker. Matches the start of a code
// or part of a name, the exact code first. Each item's `ticker` (PTT.BK) is what a
// holding stores.

import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { searchSetSecurities } from "@/lib/db/queries/set-securities";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_QUERY_CHARS = 64;

export async function GET(req: Request) {
  const query = (new URL(req.url).searchParams.get("query") ?? "").slice(0, MAX_QUERY_CHARS);
  return withDb(() => NextResponse.json({ items: searchSetSecurities(query) }));
}
