import { NextResponse } from "next/server";
import { z } from "zod";
import { accountUser } from "@/lib/api/account-user";
import { withDb } from "@/lib/api/with-db";
import { mcpEnabled } from "@/lib/auth/base-url";
import { NOT_FRESH_CODE } from "@/lib/auth/fresh-session";
import { hasFreshSession } from "@/lib/auth/session";
import { APP_KEY_NAME_MAX, createAppKey, listAppKeys } from "@/lib/mcp/app-keys";
import { logSecurityEvent } from "@/lib/security-log";

// Create an API key: a bearer key for an MCP client that can't sign in through
// a browser. The plaintext key is in this response only.
export const dynamic = "force-dynamic";

/** Live keys per user; a guard against runaway creation. */
const MAX_LIVE_KEYS = 20;

const createBody = z.object({
  name: z.string().trim().min(1).max(APP_KEY_NAME_MAX),
  expiresInDays: z.number().int().min(1).max(3650).nullish(),
  /**
   * "add" also lets the key add data; "edit" also lets it edit and delete
   * existing data (each change can be undone). "write" is the older name of
   * "add", kept for a page loaded before the rename.
   */
  access: z
    .enum(["read", "add", "edit", "write"])
    .default("read")
    .transform((a) => (a === "write" ? "add" : a)),
});

export async function POST(req: Request) {
  return withDb(async (ctx) => {
    const userId = accountUser(ctx);
    if (typeof userId !== "string") return userId;
    if (!mcpEnabled()) return NextResponse.json({ error: "mcp_unavailable" }, { status: 404 });
    // A key can outlive the session it was made in by years.
    if (!(await hasFreshSession())) {
      return NextResponse.json(
        { error: "session_not_fresh", code: NOT_FRESH_CODE, message: "Sign in again to continue." },
        { status: 403 },
      );
    }
    const parsed = createBody.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "validation_failed",
          message: `Give the key a name (up to ${APP_KEY_NAME_MAX} characters).`,
        },
        { status: 400 },
      );
    }
    if (listAppKeys(userId).length >= MAX_LIVE_KEYS) {
      return NextResponse.json(
        { error: "too_many_keys", message: `Revoke a key first (limit ${MAX_LIVE_KEYS}).` },
        { status: 409 },
      );
    }
    const days = parsed.data.expiresInDays;
    const { key, summary } = createAppKey({
      userId,
      name: parsed.data.name,
      expiresAt: days ? new Date(Date.now() + days * 86_400_000) : null,
      access: parsed.data.access,
    });
    logSecurityEvent("api_key_created", { userId, detail: parsed.data.access });
    return NextResponse.json({ key, summary }, { status: 201 });
  });
}
