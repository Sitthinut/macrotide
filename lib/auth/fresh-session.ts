// A recent sign-in, for the few actions that give someone a lasting way in: adding
// or removing a passkey, linking or unlinking Google, creating an API key,
// connecting an app, and showing or replacing the broker import token. A session
// lasts 30 days, so one left open or copied could otherwise be turned into access
// that outlives it.

/** How long after signing in those actions work without confirming again. */
export const FRESH_AGE_SECONDS = 24 * 60 * 60;

/** better-auth's own code for a session that is too old, used by our routes too. */
export const NOT_FRESH_CODE = "SESSION_NOT_FRESH";

export function isFresh(signedInAt: Date | string | number, now = Date.now()): boolean {
  return now - new Date(signedInAt).getTime() < FRESH_AGE_SECONDS * 1000;
}

/** Whether a refused call should be retried after the user confirms who they are. */
export function needsConfirming(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === NOT_FRESH_CODE
  );
}
