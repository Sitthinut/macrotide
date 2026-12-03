import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/auth/[...all]/route";
import { appDb } from "@/lib/db/client";
import {
  account as accountTable,
  passkey as passkeyTable,
  user as userTable,
} from "@/lib/db/schema";
import { PASSKEY_LOCKOUT_CODE, UNLINK_LOCKOUT_CODE } from "./account-rules";
import { baseURL } from "./base-url";
import { auth } from "./index";
import { isPlaceholderEmail, placeholderEmail } from "./placeholder-email";

// Drives better-auth's real /unlink-account endpoint, with macrotide's account
// hooks, against the per-worker test app.db (tests/setup-db.ts).

async function userWithGoogle() {
  const { headers: setCookie, response } = await auth.api.signUpEmail({
    body: {
      email: placeholderEmail(),
      name: "Unlink Test",
      password: randomBytes(24).toString("base64url"),
    },
    returnHeaders: true,
  });
  const cookie = setCookie
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const userId = response.user.id;
  const ctx = await auth.$context;
  const google = await ctx.internalAdapter.createAccount({
    userId,
    providerId: "google",
    accountId: `google-sub-${randomUUID()}`,
  });
  // What linking adopts from Google, which this shortcut skips.
  appDb
    .update(userTable)
    .set({ email: `unlink-${randomUUID()}@example.test`, emailVerified: true })
    .where(eq(userTable.id, userId))
    .run();
  return { userId, google, headers: new Headers({ cookie }) };
}

function addPasskey(userId: string): string {
  const id = randomUUID();
  appDb
    .insert(passkeyTable)
    .values({
      id,
      publicKey: "test-public-key",
      userId,
      credentialID: randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
    })
    .run();
  return id;
}

function passkeys(userId: string) {
  return appDb.select().from(passkeyTable).where(eq(passkeyTable.userId, userId)).all();
}

function googleRows(userId: string) {
  return appDb
    .select()
    .from(accountTable)
    .where(eq(accountTable.userId, userId))
    .all()
    .filter((a) => a.providerId === "google");
}

describe("unlinkAccount", () => {
  it("refuses to remove the only sign-in method, with the lockout code", async () => {
    const { userId, google, headers } = await userWithGoogle();

    const err = await auth.api
      .unlinkAccount({ body: { accountId: google.id }, headers })
      .then(() => null)
      .catch((e: { body?: { code?: string; message?: string } }) => e);

    expect(err?.body?.code).toBe(UNLINK_LOCKOUT_CODE);
    expect(err?.body?.message).toMatch(/only way to sign in/);
    expect(googleRows(userId)).toHaveLength(1);
  });

  it("selects by the account row id, not the provider name", async () => {
    const { userId, headers } = await userWithGoogle();
    addPasskey(userId);

    await expect(
      auth.api.unlinkAccount({ body: { accountId: "google" }, headers }),
    ).rejects.toMatchObject({ body: { code: "ACCOUNT_NOT_FOUND" } });
    expect(googleRows(userId)).toHaveLength(1);
  });

  it("unlinks when a passkey remains, and resets the email to a placeholder", async () => {
    const { userId, google, headers } = await userWithGoogle();
    addPasskey(userId);

    const res = await auth.api.unlinkAccount({ body: { accountId: google.id }, headers });

    expect(res).toEqual({ status: true });
    expect(googleRows(userId)).toHaveLength(0);
    const row = appDb.select().from(userTable).where(eq(userTable.id, userId)).get();
    expect(isPlaceholderEmail(row?.email)).toBe(true);
  });
});

describe("deletePasskey", () => {
  async function userWithPasskeyOnly() {
    const who = await userWithGoogle();
    appDb.delete(accountTable).where(eq(accountTable.id, who.google.id)).run();
    return { ...who, passkeyId: addPasskey(who.userId) };
  }

  it("refuses to remove the only sign-in method, with the lockout code", async () => {
    const { userId, passkeyId, headers } = await userWithPasskeyOnly();

    await expect(
      auth.api.deletePasskey({ body: { id: passkeyId }, headers }),
    ).rejects.toMatchObject({
      body: { code: PASSKEY_LOCKOUT_CODE, message: expect.stringMatching(/only way to sign in/) },
    });
    expect(passkeys(userId)).toHaveLength(1);
  });

  it("removes one while another remains", async () => {
    const { userId, passkeyId, headers } = await userWithPasskeyOnly();
    const other = addPasskey(userId);

    await auth.api.deletePasskey({ body: { id: passkeyId }, headers });
    expect(passkeys(userId).map((p) => p.id)).toEqual([other]);
  });

  it("removes the last one while Google is linked", async () => {
    const { userId, headers } = await userWithGoogle();
    const id = addPasskey(userId);

    await auth.api.deletePasskey({ body: { id }, headers });
    expect(passkeys(userId)).toHaveLength(0);
  });

  it("leaves someone else's passkey to the endpoint's own refusal", async () => {
    const { headers } = await userWithPasskeyOnly();
    const other = await userWithPasskeyOnly();

    const err = await auth.api
      .deletePasskey({ body: { id: other.passkeyId }, headers })
      .then(() => null)
      .catch((e: { body?: { code?: string } }) => e);
    expect(err).not.toBeNull();
    expect(err?.body?.code).not.toBe(PASSKEY_LOCKOUT_CODE);
    expect(passkeys(other.userId)).toHaveLength(1);
  });
});

describe("removals sent together", () => {
  // Slow deletes, so that each removal is decided before the other has happened.
  beforeEach(async () => {
    const { adapter } = await auth.$context;
    const remove = adapter.delete.bind(adapter);
    vi.spyOn(adapter, "delete").mockImplementation(async (data) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return remove(data);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const post = (headers: Headers, path: string, body: unknown) =>
    POST(
      new Request(`${baseURL()}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseURL(),
          cookie: headers.get("cookie") ?? "",
        },
        body: JSON.stringify(body),
      }),
    );

  it("keep one of two passkeys", async () => {
    const { userId, google, headers } = await userWithGoogle();
    appDb.delete(accountTable).where(eq(accountTable.id, google.id)).run();
    const ids = [addPasskey(userId), addPasskey(userId)];

    const res = await Promise.all(
      ids.map((id) => post(headers, "/passkey/delete-passkey", { id })),
    );
    expect(res.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(passkeys(userId)).toHaveLength(1);
  });

  it("keep the passkey or Google", async () => {
    for (const passkeyFirst of [true, false]) {
      const { userId, google, headers } = await userWithGoogle();
      const id = addPasskey(userId);
      const calls = [
        () => post(headers, "/passkey/delete-passkey", { id }),
        () => post(headers, "/unlink-account", { accountId: google.id }),
      ];
      if (!passkeyFirst) calls.reverse();

      const res = await Promise.all(calls.map((call) => call()));
      expect(res.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(passkeys(userId).length + googleRows(userId).length).toBe(1);
    }
  });
});
