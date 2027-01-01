// GET from SEC EDGAR, kept under its "Fair Access" limit of 10 requests a second.
//
// The limit is per address, so every caller in the process shares one gate. SEC answers a
// burst with a 429 and now and then sends a 503; one later retry clears almost all.

import { secEdgarUserAgent } from "./user-agent";

const MIN_INTERVAL_MS = 125; // 8 a second

/** Covers the body too: the largest filings run to 10 MB. */
const TIMEOUT_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let nextSlot = 0;

async function gate(): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, nextSlot);
  nextSlot = start + MIN_INTERVAL_MS;
  if (start > now) await sleep(start - now);
}

/** The response when it is a success, else null. */
export async function secEdgarGet(
  url: string,
  accept: string,
  retries = 1,
): Promise<Response | null> {
  for (let attempt = 0; ; attempt++) {
    await gate();
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": secEdgarUserAgent(), Accept: accept },
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return res;
      if (attempt >= retries || (res.status < 500 && res.status !== 429)) return null;
    } catch {
      if (attempt >= retries) return null;
    }
    await sleep(1200);
  }
}
