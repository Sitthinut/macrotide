// Saves what was said about holdings in a target made of rules. The server applies it to the
// rules as they are now, so a screen open for a while never writes back an older copy.

import { invalidate } from "@/lib/fetchers/swr";
import { writeFetch } from "@/lib/fetchers/write";
import type { FundRef } from "@/lib/portfolio/target-rules";

export interface SortBody {
  place?: { fund: FundRef; groupId: string | null };
  count?: { portfolioId?: string; fund?: FundRef; stocks: number | null };
}

/** Save answers about holdings, all of them or none; throws with words to show. */
export async function saveSorts(modelId: string, sort: readonly SortBody[]): Promise<void> {
  const res = await writeFetch(`/api/models/${encodeURIComponent(modelId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sort }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(
      typeof body?.message === "string" ? body.message : "Couldn't save this. Try again.",
    );
  }
  await invalidate("/api/models");
}
