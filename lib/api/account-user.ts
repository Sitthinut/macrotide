import "server-only";
import { NextResponse } from "next/server";
import type { DbContext } from "@/lib/db/context";

/**
 * The signed-in account's user id, or a 403 response for a caller with no
 * account: a demo session, or single-owner dev mode (`AUTH_DISABLED`). For
 * routes that manage account-level things (connected apps, app keys) rather
 * than portfolio data.
 */
export function accountUser(ctx: DbContext): string | NextResponse {
  if (ctx.isDemo || !ctx.userId) {
    return NextResponse.json(
      { error: "account_required", message: "Sign in to manage connected apps." },
      { status: 403 },
    );
  }
  return ctx.userId;
}
