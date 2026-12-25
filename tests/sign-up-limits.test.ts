// How many accounts there may be and how fast they are made, for both ways to sign up,
// and that neither ever stands in the way of signing in.

import { randomBytes, randomUUID } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/auth/[...all]/route";
import { auth } from "@/lib/auth";
import { baseURL } from "@/lib/auth/base-url";
import { oauthErrorMessage } from "@/lib/auth/oauth-errors";
import {
  endOldestSessions,
  MAX_NAME_LENGTH,
  MAX_SESSIONS,
  resetSweepForTests,
  sweepExpiredSignIns,
} from "@/lib/auth/session-limits";
import { countAccounts } from "@/lib/auth/sign-up-limits";
import { SIGN_UP_MESSAGES } from "@/lib/auth/sign-up-messages";
import { appDb, appSqlite } from "@/lib/db/client";
import { account, buckets, passkey, session, user, verification } from "@/lib/db/schema";
import { checkDatabaseRoom } from "@/lib/db/storage-limit";

const HOUR = 60 * 60_000;
let nth = 0;

/** Sign up as the login page does. Each call comes from its own address unless given one. */
const signUp = (ip = `198.51.100.${++nth}`, name = "Someone", userAgent = "test") =>
  POST(
    new Request(`${baseURL()}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseURL(),
        "cf-connecting-ip": ip,
        "user-agent": userAgent,
      },
      body: JSON.stringify({
        email: `${randomUUID()}@passkey.invalid`,
        name,
        password: randomBytes(24).toString("hex"),
      }),
    }),
  );
/** The account a first Google sign-in creates. */
const googleSignUp = async () =>
  (await auth.$context).internalAdapter.createOAuthUser(
    { email: `${randomUUID()}@example.com`, name: "Someone", emailVerified: true },
    { providerId: "google", accountId: randomUUID() },
  );
const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;
const accounts = () => appDb.select({ n: count() }).from(user).get()?.n ?? 0;
const forgetCounters = () =>
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();

beforeEach(() => {
  forgetCounters();
  for (const table of [passkey, account, session, buckets]) appDb.delete(table).run();
  appSqlite.exec('DELETE FROM account_tier; DELETE FROM "user"');
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the ceiling on accounts", () => {
  it("refuses a new one by passkey or Google, says so, and creates nothing", async () => {
    vi.stubEnv("MAX_ACCOUNTS", "2");
    expect((await signUp()).status).toBe(200);
    expect((await signUp()).status).toBe(200);
    const refused = await signUp();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({
      code: "accounts_full",
      message: SIGN_UP_MESSAGES.accounts_full,
    });
    expect(refused.headers.get("set-cookie")).toBeNull();
    // The Google callback redirects back to the sign-in page with this code.
    await expect(googleSignUp()).rejects.toMatchObject({ body: { code: "accounts_full" } });
    expect(oauthErrorMessage("accounts_full")).toBe(SIGN_UP_MESSAGES.accounts_full);
    expect(accounts()).toBe(2);
    expect(appDb.select().from(buckets).all()).toHaveLength(2);
  });

  it("doesn't stop someone who has an account from signing in", async () => {
    await signUp();
    const id = appDb.select().from(user).get()?.id ?? "";
    vi.stubEnv("MAX_ACCOUNTS", "1");
    vi.stubEnv("MAX_SIGNUPS_PER_HOUR", "1");
    checkDatabaseRoom(appSqlite, { databaseBytes: 1, freeDiskBytes: 0 });
    try {
      expect(await codeOf(await signUp())).toBe("sign_ups_paused");
      const made = await (await auth.$context).internalAdapter.createSession(id);
      expect(made.userId).toBe(id);
    } finally {
      checkDatabaseRoom(appSqlite, { databaseBytes: 1, freeDiskBytes: null });
    }
  });

  it("doesn't count one whose owner never finished and can't get back in", async () => {
    await signUp();
    await signUp();
    await googleSignUp();
    expect(countAccounts()).toBe(3);
    // The sign-ups' sessions end; one had added a passkey.
    const [first] = appDb.select().from(session).all();
    appDb.delete(session).run();
    appDb
      .insert(passkey)
      .values({
        ...{ id: "p", userId: first.userId, publicKey: "k", credentialID: "c" },
        ...{ counter: 0, deviceType: "singleDevice", backedUp: false },
      })
      .run();
    expect(countAccounts()).toBe(2);
    expect(accounts()).toBe(3);
  });

  it("is off at 0", async () => {
    await signUp();
    vi.stubEnv("MAX_ACCOUNTS", "0");
    expect((await signUp()).status).toBe(200);
  });
});

describe("the brake on new accounts", () => {
  it("covers every address together, also when they arrive at once", async () => {
    vi.stubEnv("MAX_SIGNUPS_PER_HOUR", "3");
    const all = await Promise.all(Array.from({ length: 8 }, () => signUp()));
    expect(all.filter((r) => r.status === 200)).toHaveLength(3);
    const refused = all.filter((r) => r.status === 429);
    expect(refused).toHaveLength(5);
    expect(await codeOf(refused[0])).toBe("sign_ups_busy");
    await expect(googleSignUp()).rejects.toMatchObject({ body: { code: "sign_ups_busy" } });
    expect(accounts()).toBe(3);
  });

  it("gives one address only a part, so it can't use it up for everyone", async () => {
    vi.stubEnv("MAX_SIGNUPS_PER_HOUR", "12");
    const same = [];
    for (let i = 0; i < 4; i++) same.push((await signUp("203.0.113.9")).status);
    expect(same).toEqual([200, 200, 429, 429]);
    expect((await signUp()).status).toBe(200);
  });

  it("holds across a restart, and lets go after an hour", async () => {
    vi.stubEnv("MAX_SIGNUPS_PER_HOUR", "2");
    await signUp();
    await signUp();
    forgetCounters();
    expect((await signUp()).status).toBe(429);
    appDb
      .update(user)
      .set({ createdAt: new Date(Date.now() - HOUR - 1000) })
      .run();
    expect((await signUp()).status).toBe(200);
  });
});

describe("a passkey's name", () => {
  it("is refused when no real one is that long", async () => {
    for (const path of ["verify-registration", "update-passkey"]) {
      const res = await POST(
        new Request(`${baseURL()}/api/auth/passkey/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: baseURL() },
          body: JSON.stringify({ id: "p", response: {}, name: "n".repeat(MAX_NAME_LENGTH + 1) }),
        }),
      );
      expect(await codeOf(res), path).toBe("NAME_TOO_LONG");
    }
  });
});

describe("what a sign-in leaves behind", () => {
  it("is cut to size", async () => {
    await signUp(undefined, "n".repeat(5000), "u".repeat(5000));
    expect(appDb.select().from(user).get()?.name).toHaveLength(MAX_NAME_LENGTH);
    expect(appDb.select().from(session).get()?.userAgent).toHaveLength(512);
    const id = appDb.select().from(user).get()?.id ?? "";
    await (await auth.$context).internalAdapter.updateUser(id, {
      name: "m".repeat(5000),
      image: `https://example.com/${"i".repeat(5000)}`,
    });
    expect(appDb.select().from(user).get()).toMatchObject({
      name: "m".repeat(MAX_NAME_LENGTH),
      image: null,
    });
  });

  it("ends the oldest sessions past the limit, and only that user's", async () => {
    await signUp();
    await signUp();
    const [mine, other] = appDb.select().from(user).all();
    appDb.delete(session).run();
    const at = (i: number) => new Date(Date.now() + i * 1000);
    const row = (userId: string, i: number) => ({
      ...{ id: `${userId}-${i}`, token: `${userId}-${i}`, userId, expiresAt: at(100_000) },
      ...{ createdAt: at(i), updatedAt: at(i) },
    });
    for (let i = 0; i < MAX_SESSIONS + 5; i++) appDb.insert(session).values(row(mine.id, i)).run();
    appDb.insert(session).values(row(other.id, -500)).run();
    endOldestSessions(mine.id);
    const left = appDb.select().from(session).where(eq(session.userId, mine.id)).all();
    expect(left).toHaveLength(MAX_SESSIONS);
    expect(left.map((s) => s.id)).not.toContain(`${mine.id}-4`);
    expect(left.map((s) => s.id)).toContain(`${mine.id}-5`);
    expect(appDb.select().from(session).where(eq(session.userId, other.id)).all()).toHaveLength(1);
  });

  it("is swept once expired", async () => {
    await signUp();
    appDb.delete(verification).run();
    appDb
      .insert(verification)
      .values([
        { id: "old", identifier: "a", value: "v", expiresAt: new Date(Date.now() - 1000) },
        { id: "live", identifier: "b", value: "v", expiresAt: new Date(Date.now() + HOUR) },
      ])
      .run();
    appDb
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .run();
    resetSweepForTests();
    sweepExpiredSignIns();
    expect(
      appDb
        .select()
        .from(verification)
        .all()
        .map((v) => v.id),
    ).toEqual(["live"]);
    expect(appDb.select().from(session).all()).toEqual([]);
  });
});
