// One person's requests take turns at the thread everyone shares: they never run back to
// back, slow down and then wait once they take far more than the app needs, and none of
// that touches anyone else.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BusyError,
  DEMO_WORK_MS,
  MAX_WAITING,
  nextTurn,
  refusedResponse,
  resetWorkForTests,
  SlowBodyError,
  takeTurn,
  USER_WORK_MS,
} from "@/lib/api/work-turns";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { requestInfo } from "@/lib/request-info";

const user = (userId: string | null) =>
  ({ userId, isDemo: false, sessionId: "owner" }) as unknown as DbContext;
const demo = (sessionId: string) =>
  ({ userId: null, isDemo: true, sessionId }) as unknown as DbContext;

let clock = 0;
/** One request whose database work takes `ms`. */
async function work(ctx: DbContext, ms: number, log?: string[], name = ""): Promise<void> {
  await takeTurn(ctx);
  clock += ms;
  log?.push(name);
}
/** Let everything that is ready run, `ms` later. */
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e) => e,
  );

beforeEach(() => {
  clock = 0;
  resetWorkForTests();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a caller's turns", () => {
  it("let others in between requests sent together", async () => {
    const log: string[] = [];
    const flood = Array.from({ length: 5 }, (_, i) => work(user("ann"), 10, log, `ann ${i}`));
    // A request that reaches the server while those are under way.
    setImmediate(() => log.push("ben arrives"));
    await Promise.all(flood);
    expect(log).toHaveLength(6);
    expect(log.indexOf("ben arrives")).toBeLessThanOrEqual(2);
  });

  it("go first to a request already begun", async () => {
    const log: string[] = [];
    const twoParts = async (name: string) => {
      await work(user("ann"), 1, log, `${name} begins`);
      await runWithDbContext(user("ann"), () => nextTurn());
      log.push(`${name} ends`);
    };
    await Promise.all([twoParts("a"), twoParts("b"), twoParts("c")]);
    expect(log).toEqual(["a", "b", "c"].flatMap((n) => [`${n} begins`, `${n} ends`]));
  });

  it("slow down after two seconds of work, so others get half the time", async () => {
    const log: string[] = [];
    const all = Array.from({ length: 5 }, (_, i) => work(user("ann"), 1000, log, String(i)));
    await settle();
    expect(log).toEqual(["0", "1", "2"]);
    await settle(999);
    expect(log).toHaveLength(3);
    await settle(1);
    expect(log).toHaveLength(4);
    await settle(1000);
    await Promise.all(all);
  });

  it("run out for a minute past the most anyone may take, for that caller alone", async () => {
    await work(user("ann"), USER_WORK_MS);
    await settle(1);
    const refused = await refusal(takeTurn(user("ann")));
    expect(refused).toBeInstanceOf(BusyError);
    await expect(work(user("ben"), 10)).resolves.toBeUndefined();
    await settle(60_000);
    await expect(work(user("ann"), 10)).resolves.toBeUndefined();
  });

  it("refuse what was already waiting when they run out", async () => {
    const first = work(user("ann"), USER_WORK_MS);
    const second = refusal(work(user("ann"), 1));
    await first;
    await settle();
    expect(await second).toBeInstanceOf(BusyError);
  });

  it("have a line only so long", async () => {
    const line = Array.from({ length: MAX_WAITING }, () => work(user("ann"), 0));
    expect(await refusal(takeTurn(user("ann")))).toBeInstanceOf(BusyError);
    await expect(work(user("ben"), 0)).resolves.toBeUndefined();
    await Promise.all(line);
  });

  it("don't apply to the app's own work or a single-owner instance", async () => {
    for (let i = 0; i < 3; i++) await work(user(null), USER_WORK_MS);
    await expect(work(user(null), 1)).resolves.toBeUndefined();
  });
});

describe("demo sessions at one address", () => {
  const at = <T>(fn: () => Promise<T>) =>
    requestInfo.run({ ip: "203.0.113.5", country: "", userAgent: "", userId: null }, fn);

  it("share a line, but one can't use up another's time", async () => {
    await at(() => work(demo("one"), DEMO_WORK_MS));
    await settle();
    expect(await refusal(at(() => takeTurn(demo("one"))))).toBeInstanceOf(BusyError);
    await expect(at(() => work(demo("two"), 1000))).resolves.toBeUndefined();
    // In one line: after that much work the next waits its turn.
    const log: string[] = [];
    const next = at(() => work(demo("three"), 1, log, "three"));
    await settle();
    expect(log).toEqual([]);
    await settle(1000);
    await next;
    expect(log).toEqual(["three"]);
  });
});

describe("a demo's minute", () => {
  /** Open the app: a screen's requests sent together, taking `ms` of work in all. */
  const open = (ms: number) =>
    Promise.all(Array.from({ length: 17 }, () => refusal(work(demo("one"), ms / 17))));
  /** Run it to the end, however long the spacing makes it. */
  const done = async (page: Promise<unknown[]>) => {
    for (let i = 0; i < 40; i++) await settle(250);
    return (await page).filter((r) => r !== null);
  };

  it("has room for a first load with cold caches and several reloads", async () => {
    expect(await done(open(8000))).toEqual([]);
    for (let i = 0; i < 4; i++) expect(await done(open(1700))).toEqual([]);
  });

  it("still runs out for a flood", async () => {
    const pages = Array.from({ length: 5 }, () => open(8000));
    for (let i = 0; i < 100; i++) await settle(500);
    const refused = (await Promise.all(pages)).flat().filter((r) => r instanceof BusyError);
    expect(refused.length).toBeGreaterThan(30);
  });
});

describe("the answer", () => {
  it("says what to do and when", async () => {
    const res = refusedResponse(new BusyError(42_100));
    expect(res?.status).toBe(429);
    expect(res?.headers.get("retry-after")).toBe("43");
    expect(await res?.json()).toMatchObject({
      error: "busy",
      message: expect.stringContaining("try again"),
    });
    expect(refusedResponse(new SlowBodyError())?.status).toBe(408);
    expect(refusedResponse(new Error("other"))).toBeNull();
  });
});
