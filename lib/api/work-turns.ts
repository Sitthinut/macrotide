import "server-only";
// Fair turns at the one thread everyone shares. Database reads and the math on them
// run to the end before anything else can, so requests sent together by one person
// would hold up everybody. Here each caller's blocks of work run one at a time, others
// get in between, and a caller who has used far more than the app ever needs waits.
// There is no limit on how many people use the app at once.
import { type DbContext, getDbContext } from "@/lib/db/context";
import { requestInfo } from "@/lib/request-info";
import { clientIp } from "./rate-limit";

const WINDOW_MS = 60_000;
/** Working time one user may take in a minute. Opening the app on a very large ledger takes about two seconds. */
export const USER_WORK_MS = 20_000;
/**
 * The same for a demo session. Its data is small, but opening the app takes seconds of
 * work while the server's caches are cold, whoever comes first.
 */
export const DEMO_WORK_MS = 20_000;
/** Past this much in a minute, a caller's next block waits as long as the last one ran, leaving others half the time. */
const PACE_AFTER_MS = 2_000;
/** Blocks one caller may have waiting. A page asks for about twenty things at once. */
export const MAX_WAITING = 100;

/** Someone has asked for more than their share for now. */
export class BusyError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("You're asking for a lot at once. Please wait a minute, then try again.");
  }
}

/** A request's body didn't arrive in time. */
export class SlowBodyError extends Error {
  constructor() {
    super("The upload took too long. Please check your connection, then try again.");
  }
}

interface Usage {
  usedMs: number;
  windowStart: number;
}
interface Line extends Usage {
  running: boolean;
  waiting: { spender: Usage; budgetMs: number; go: () => void; refuse: (e: BusyError) => void }[];
}

// On globalThis because Next bundles each route separately, and they share one thread.
const store = globalThis as unknown as { __macrotideWork?: Map<string, Line> };
store.__macrotideWork ??= new Map();
const lines = store.__macrotideWork;
const SWEEP_THRESHOLD = 5_000;

function lineOf(key: string): Line {
  const now = Date.now();
  let line = lines.get(key);
  if (!line) {
    if (lines.size >= SWEEP_THRESHOLD)
      for (const [k, l] of lines)
        if (!l.running && now - l.windowStart >= WINDOW_MS) lines.delete(k);
    line = { usedMs: 0, windowStart: now, running: false, waiting: [] };
    lines.set(key, line);
  }
  return line;
}

function usedBy(u: Usage): number {
  if (Date.now() - u.windowStart >= WINDOW_MS) {
    u.usedMs = 0;
    u.windowStart = Date.now();
  }
  return u.usedMs;
}

/** Whose turn it is, and whose time it takes; null for the app's own work and for single-owner mode. */
function callerOf(ctx: DbContext): { line: string; spender: string; budgetMs: number } | null {
  if (ctx.userId) {
    const key = `user:${ctx.userId}`;
    return { line: key, spender: key, budgetMs: USER_WORK_MS };
  }
  if (!ctx.isDemo) return null;
  // Demos are free to start, so one address's share a line. Each spends its own time,
  // so one visitor's demo never uses up a neighbor's.
  const ip = requestInfo.getStore()?.ip;
  const address = ip && clientIp({ headers: new Headers({ "cf-connecting-ip": ip }) });
  const spender = `demo:${ctx.sessionId}`;
  return { line: address ? `demo-address:${address}` : spender, spender, budgetMs: DEMO_WORK_MS };
}

function next(line: Line): void {
  const entry = line.waiting.shift();
  if (!entry) {
    line.running = false;
    return;
  }
  line.running = true;
  if (usedBy(entry.spender) >= entry.budgetMs) {
    entry.refuse(busy(entry.spender));
    next(line);
    return;
  }
  const start = performance.now();
  entry.go();
  // `go` queued the caller's code; this is queued behind it, so it runs once that code
  // finishes or first waits for something.
  queueMicrotask(() => {
    const took = performance.now() - start;
    const paced = usedBy(line) >= PACE_AFTER_MS;
    line.usedMs += took;
    if (entry.spender !== line) entry.spender.usedMs += took;
    if (paced) setTimeout(next, took, line);
    else setImmediate(next, line);
  });
}

const busy = (u: Usage) => new BusyError(Math.max(1000, u.windowStart + WINDOW_MS - Date.now()));

/**
 * {@link takeTurn} for a request that has already begun and has another heavy part to
 * do, after waiting for something. It goes ahead of requests not yet begun, so only one
 * of a caller's holds its data in memory at a time.
 */
export const nextTurn = (): Promise<void> => takeTurn(getDbContext(), true);

/**
 * Wait for this caller's turn, then do the heavy work straight after the `await`, with
 * no wrapper in between: the turn lasts until the code next waits for something.
 * Rejects with {@link BusyError} when they have used up their share.
 */
export function takeTurn(ctx: DbContext, begun = false): Promise<void> {
  const caller = callerOf(ctx);
  if (!caller) return Promise.resolve();
  const line = lineOf(caller.line);
  const spender = caller.spender === caller.line ? line : lineOf(caller.spender);
  if (!begun && line.waiting.length >= MAX_WAITING) return Promise.reject(new BusyError(5_000));
  return new Promise((go, refuse) => {
    const entry = { spender, budgetMs: caller.budgetMs, go, refuse };
    if (begun) line.waiting.unshift(entry);
    else line.waiting.push(entry);
    if (line.running) return;
    line.running = true;
    queueMicrotask(() => next(line)); // after the caller has begun to wait on this
  });
}

/** The answer to a request refused by either error above, or null for another one. */
export function refusedResponse(error: unknown): Response | null {
  if (error instanceof SlowBodyError)
    return Response.json({ error: "too_slow", message: error.message }, { status: 408 });
  if (!(error instanceof BusyError)) return null;
  return Response.json(
    { error: "busy", message: error.message },
    { status: 429, headers: { "Retry-After": String(Math.ceil(error.retryAfterMs / 1000)) } },
  );
}

/** Test hook: forget everyone's use. */
export function resetWorkForTests(): void {
  lines.clear();
}
