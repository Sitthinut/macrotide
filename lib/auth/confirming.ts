// Confirming with Google leaves the page, and at Google the user can pick any of
// their accounts. This remembers, across that trip, whose confirmation it was, so
// coming back as someone else is noticed instead of carrying on as them.

const KEY = "macrotide_confirming";

/** Call before leaving for Google. */
export function startConfirming(userId: string): void {
  try {
    window.sessionStorage.setItem(KEY, userId);
  } catch {
    // Storage unavailable: the trip still works, without this check.
  }
}

/** Whether a confirmation started by another user has just come back as this one. */
export function confirmedAsSomeoneElse(userId: string): boolean {
  try {
    const expected = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    return expected !== null && expected !== userId;
  } catch {
    return false;
  }
}

/** Shown on the sign-in page after that. */
export const OTHER_ACCOUNT_CODE = "confirmed_other_account";
