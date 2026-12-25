import { beforeEach, describe, expect, it } from "vitest";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { requestInfo } from "@/lib/request-info";
import { mayFetchMarketData, USER_LOOKUPS } from "./lookup-limit";

const as = (ctx: Partial<DbContext>, ip = "203.0.113.7") =>
  requestInfo.run({ ip, country: "", userAgent: "", userId: null }, () =>
    runWithDbContext(ctx as DbContext, mayFetchMarketData),
  );
const user = (userId: string) => ({ userId, isDemo: false, sessionId: "owner" });
const demo = (sessionId: string) => ({ userId: null, isDemo: true, sessionId });
/** How many of `n` tries went through. */
const allowed = (n: number, ctx: Partial<DbContext>, ip?: string) =>
  Array.from({ length: n }, () => as(ctx, ip)).filter(Boolean).length;

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("fetching prices nobody has yet", () => {
  it("is limited per user, so one can't use up the quotas everyone shares", () => {
    expect(allowed(USER_LOOKUPS.limit + 50, user("ann"))).toBe(USER_LOOKUPS.limit);
    expect(as(user("ben"))).toBe(true);
  });

  it("is limited per address for demos, whatever session asks", () => {
    expect(allowed(80, demo("one")) + allowed(80, demo("two"))).toBe(100);
    expect(as(demo("three"), "203.0.113.8")).toBe(true);
  });

  it("isn't limited for the app's own jobs", () => {
    expect(allowed(USER_LOOKUPS.limit * 2, { userId: null, isDemo: false })).toBe(
      USER_LOOKUPS.limit * 2,
    );
  });
});
