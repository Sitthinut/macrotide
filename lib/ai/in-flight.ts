import "server-only";

// How many model calls one user may have running at once. The daily limits are
// checked before a call and counted after it, so without this any number of
// requests sent together would all pass the same check.

/**
 * `turn`: what the user asked for, a chat reply or a screenshot. The app itself
 * sends one of each at a time, so three leaves room for a second tab.
 * `background`: titles and memory notes around a chat. Their own count, so they
 * never make the user wait.
 */
export type AiWork = "turn" | "background";
const MAX_RUNNING = 3;

/**
 * Longest a chat reply may take, all its steps, tools and retries together. The
 * slowest model measured for the Advisor (docs/explanation/inference-strategy.md)
 * averaged just over three minutes on its hardest questions; the ones in use take
 * well under one.
 */
export const REPLY_TIMEOUT_MS = 5 * 60_000;

/**
 * Longest one short call around a chat may take (a summary, a title, memory notes,
 * reading a picture). Work that makes several in a row makes at most four.
 */
export const HELPER_TIMEOUT_MS = 90_000;

/**
 * A place is given back when its work ends, in every outcome, and the timeouts above
 * end it well before this. The backstop for anything they don't cover.
 */
const STALE_MS = 10 * 60_000;

// On globalThis because Next bundles each route separately, and they share one count.
const store = globalThis as unknown as { __macrotideAiRunning?: Map<string, Map<symbol, number>> };
store.__macrotideAiRunning ??= new Map();
const running = store.__macrotideAiRunning;

/**
 * Take a place for one piece of work, or null when the user has enough running.
 * Returns the call that gives it back, safe to repeat. Without a user
 * (AUTH_DISABLED, a demo session) there is no daily limit to protect and no cap.
 */
export function startAiWork(userId: string | null, work: AiWork): (() => void) | null {
  if (userId === null) return () => {};
  const key = `${work}:${userId}`;
  const now = Date.now();
  const places = running.get(key) ?? new Map<symbol, number>();
  for (const [place, since] of places) if (now - since >= STALE_MS) places.delete(place);
  if (places.size >= MAX_RUNNING) return null;
  const place = Symbol();
  places.set(place, now);
  running.set(key, places);
  return () => {
    places.delete(place);
    if (places.size === 0 && running.get(key) === places) running.delete(key);
  };
}
