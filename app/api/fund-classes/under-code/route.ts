// GET /api/fund-classes/under-code?bucket=<id>&tickers=A,B — for each code more than
// one fund has used (a closed fund's code taken by a live one), the funds under it:
// name, status, dates, whether it can be held under the code (else its class codes),
// the fund an entry goes to when its dates don't settle it, and the fund the portfolio
// already holds the code as. Codes only one fund has used are left out. The Record
// sheet decides from this, with the same rule as the holdings rebuild, which fund
// each row will link to (lib/portfolio/reused-code.ts).

import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { getBucket } from "@/lib/db/queries/buckets";
import { codeFunds } from "@/lib/db/queries/fund-links";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Enough for a pasted statement; one query per shared code beyond that. */
const MAX_TICKERS = 200;

export async function GET(req: Request) {
  const url = new URL(req.url);
  const bucketId = url.searchParams.get("bucket")?.trim() || null;
  const tickers = (url.searchParams.get("tickers") ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, MAX_TICKERS);

  return withDb(() => {
    // Scoped: getBucket returns only the caller's own portfolios.
    if (bucketId && !getBucket(bucketId)) {
      return NextResponse.json({ error: "bucket_not_found" }, { status: 404 });
    }
    return NextResponse.json({ codes: codeFunds(bucketId, tickers) });
  });
}
