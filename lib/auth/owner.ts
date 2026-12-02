import "server-only";
import { isOwnerUser } from "./owner-identity";
import { getSessionUser, type SessionUser } from "./session";

export { isOwnerUser, ownerEmail } from "./owner-identity";

/**
 * Resolve the current request's session and report whether it is the owner.
 * Returns the session user too so callers can avoid a second lookup.
 */
export async function getOwnerStatus(): Promise<{ user: SessionUser | null; isOwner: boolean }> {
  const user = await getSessionUser();
  return { user, isOwner: isOwnerUser(user) };
}

/** Convenience: is the current request the owner? */
export async function isRequestOwner(): Promise<boolean> {
  return (await getOwnerStatus()).isOwner;
}
