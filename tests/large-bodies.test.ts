// Large uploads are held in memory while they arrive, so there are only so many at once,
// and none may take forever.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BODY_TIMEOUT_MS,
  MAX_LARGE,
  MAX_LARGE_PER_CALLER,
  readJsonBody,
} from "@/lib/api/read-json-body";
import { BusyError, SlowBodyError } from "@/lib/api/work-turns";
import { type DbContext, runWithDbContext } from "@/lib/db/context";

const MB = 1024 * 1024;
const as = <T>(userId: string, fn: () => Promise<T>) =>
  runWithDbContext(
    { userId, isDemo: false, sessionId: "owner" } as unknown as DbContext,
    fn,
  ) as Promise<T>;

/** An upload that has sent `sent` bytes and then waits for `finish`. */
function upload(userId: string, sent: number) {
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(`"${"x".repeat(sent)}`));
      finish = () => {
        c.enqueue(new TextEncoder().encode('"'));
        c.close();
      };
    },
  });
  const req = new Request("http://localhost/x", { method: "POST", body, duplex: "half" } as never);
  const result = as(userId, () => readJsonBody(req, 30 * MB)).catch((e: Error) => e);
  return { result, finish: () => finish() };
}
const arrive = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => vi.useRealTimers());

describe("large uploads", () => {
  it("are limited per caller, and a place comes back when one ends", async () => {
    const held = Array.from({ length: MAX_LARGE_PER_CALLER }, () => upload("ann", 3 * MB));
    await arrive();
    expect(await upload("ann", 3 * MB).result).toBeInstanceOf(BusyError);
    const small = upload("ann", 1000);
    small.finish();
    expect(await small.result).toMatchObject({ ok: true });
    const other = upload("ben", 3 * MB);
    other.finish();
    expect(await other.result).toMatchObject({ ok: true });
    for (const u of held) u.finish();
    for (const u of held) expect(await u.result).toMatchObject({ ok: true });
    const again = upload("ann", 3 * MB);
    again.finish();
    expect(await again.result).toMatchObject({ ok: true });
  });

  it("are limited for everyone together", async () => {
    const held = Array.from({ length: MAX_LARGE }, (_, i) =>
      upload(`user-${Math.floor(i / MAX_LARGE_PER_CALLER)}`, 3 * MB),
    );
    await arrive();
    expect(await upload("ben", 3 * MB).result).toBeInstanceOf(BusyError);
    for (const u of held) u.finish();
    await Promise.all(held.map((u) => u.result));
  });
});

describe("a slow upload", () => {
  it("is given up on, and its place freed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuck = Array.from({ length: MAX_LARGE_PER_CALLER }, () => upload("ann", 3 * MB));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(BODY_TIMEOUT_MS);
    for (const u of stuck) expect(await u.result).toBeInstanceOf(SlowBodyError);
    const next = upload("ann", 3 * MB);
    next.finish();
    expect(await next.result).toMatchObject({ ok: true });
  });
});
