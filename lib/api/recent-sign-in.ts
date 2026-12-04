import "server-only";
import { NextResponse } from "next/server";
import { NOT_FRESH_CODE } from "@/lib/auth/fresh-session";
import { hasFreshSession } from "@/lib/auth/session";
import { getUserId } from "@/lib/db/context";

/**
 * The refusal for a signed-in user whose sign-in is too old for what they asked
 * (lib/auth/fresh-session.ts), or null when they may go on. The page answers it
 * with "Confirm it's you". A request with no account (`AUTH_DISABLED`) has no
 * sign-in to renew and passes. Call inside `withDb`.
 */
export async function refuseOldSignIn(): Promise<NextResponse | null> {
  if (!getUserId() || (await hasFreshSession())) return null;
  return NextResponse.json(
    { error: "session_not_fresh", code: NOT_FRESH_CODE, message: "Sign in again to continue." },
    { status: 403 },
  );
}
