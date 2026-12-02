import { NextResponse } from "next/server";
import { requireApiSession } from "@/lib/api/with-db";
import { fxRateOn } from "@/lib/market/fx";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Trade-date FX rate for capturing a non-THB cost basis. Global reference data
// in the shared market.db, so no per-user scope and no withDb; a session is still
// needed, because a rate not cached yet is fetched from a provider. It reuses the same Frankfurter cross-rate path as the value fold so an
// entered basis and its later valuation can't disagree on a rate.
//
//   GET /api/fx?from=USD&on=2026-06-30  →  { from, on, rate: number | null }
//
// `rate` is "1 `from` unit, in THB" on that date; null when the cache is cold or the
// currency is unknown, so the client falls back to a manual rate rather than guess.
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

export async function GET(req: Request) {
  const denied = await requireApiSession();
  if (denied) return denied;
  const url = new URL(req.url);
  const from = (url.searchParams.get("from") ?? "").trim().toUpperCase();
  const on = (url.searchParams.get("on") ?? "").trim();
  if (!CURRENCIES.has(from)) {
    return NextResponse.json({ error: "bad_currency" }, { status: 400 });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) {
    return NextResponse.json({ error: "bad_date" }, { status: 400 });
  }
  const rate = await fxRateOn(from, on);
  return NextResponse.json({ from, on, rate });
}
