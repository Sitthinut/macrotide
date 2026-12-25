// Why an account can't be created right now. Shared by the server that refuses and the
// sign-in page, which gets only the code back from Google.

export type SignUpRefusal = "accounts_full" | "sign_ups_paused" | "sign_ups_busy";

/** What someone reads when they can't create an account right now. */
export const SIGN_UP_MESSAGES: Record<SignUpRefusal, string> = {
  accounts_full:
    "Macrotide isn't taking new accounts right now. If you already have one, you can still sign in.",
  sign_ups_paused:
    "Macrotide can't create new accounts right now. Please try again later. If you already have one, you can still sign in.",
  sign_ups_busy:
    "Many accounts were created in the last hour. Please try again in an hour. If you already have one, you can still sign in.",
};

export const isSignUpRefusal = (code: string): code is SignUpRefusal =>
  Object.hasOwn(SIGN_UP_MESSAGES, code);
