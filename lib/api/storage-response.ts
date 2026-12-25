import { NextResponse } from "next/server";
import { STORAGE_MESSAGES, type StorageRefusal, storageRefusalOf } from "@/lib/db/storage-limit";

/** The answer to a write that has no room, saying what the person can do. */
export function storageResponse(refusal: StorageRefusal): NextResponse {
  return NextResponse.json(
    { error: refusal, message: STORAGE_MESSAGES[refusal] },
    // A full account is the caller's to fix; a full database is the server's.
    { status: refusal === "storage_full" ? 413 : 503 },
  );
}

/** {@link storageResponse} for an error a write threw, or null when it's another one. */
export function storageErrorResponse(error: unknown): NextResponse | null {
  const refusal = storageRefusalOf(error);
  return refusal && storageResponse(refusal);
}
