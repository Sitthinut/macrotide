import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { learnSetCodes, listedQuoteSources } from "@/lib/db/queries/listed-codes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/quote-source?tickers=A,B,C — resolve each ticker's price source against
// the real fund catalog, the single authority: in the catalog → "thai_mutual_fund",
// otherwise → "manual" (custom). No shape guess, no seed list. Lets the importer's
// editable table show the correct source badge on the fly for ANY symbol. A plain code
// only a SET stock uses answers "market:SET", so the form treats it as priced in baht;
// it is saved under its .BK ticker. A code no catalog has is looked up on the SET first.
// Reads and fills the shared market.db; no app.db write, so it works the same in demo
// and owner sessions.
export async function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("tickers") ?? "";
  const tickers = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 100);
  if (tickers.length === 0) return NextResponse.json({});
  return withDb(async () => {
    await learnSetCodes(tickers.filter((t) => t.length >= 3));
    const { sources, setOnly } = listedQuoteSources(tickers);
    return NextResponse.json(
      Object.fromEntries([...sources].map(([t, s]) => [t, setOnly.has(t) ? "market:SET" : s])),
    );
  });
}
