// A refused load comes back when the server said to, not before, and by itself.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetcher, retryWhenAsked } from "./swr";

type Config = Parameters<typeof retryWhenAsked>[2];
const config = { errorRetryInterval: 5000 } as Config;
const opts = { retryCount: 1, dedupe: true };

const answer = (status: number, headers?: HeadersInit) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status, headers })),
  );
const failure = () =>
  fetcher("/api/x").then(
    () => null,
    (e) => e,
  );

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a refused load", () => {
  it("is asked for again once, when the server said to", async () => {
    answer(429, { "Retry-After": "40" });
    const again = vi.fn();
    retryWhenAsked(await failure(), "/api/x", config, again, opts);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(again).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(again).toHaveBeenCalledExactlyOnceWith(opts);
  });

  it("falls back to SWR's own spacing when the server names no time", async () => {
    answer(500);
    const again = vi.fn();
    const err = await failure();
    expect(err).toMatchObject({ status: 500 });
    expect(err.retryAfterMs).toBeUndefined();
    retryWhenAsked(err, "/api/x", config, again, opts);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(again).toHaveBeenCalledTimes(1);
  });
});
