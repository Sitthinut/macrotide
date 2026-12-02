import { baseURL } from "./base-url";

/**
 * Why this server must not start, or null. `AUTH_DISABLED=1` lets anyone who can
 * reach the app read and change everything in it, so it is for a machine only its
 * owner reaches: not for an instance that has a public address.
 */
export function openAccessProblem(): string | null {
  if (process.env.AUTH_DISABLED !== "1") return null;
  const { protocol, hostname } = new URL(baseURL());
  if (protocol !== "https:" || hostname === "localhost") return null;
  return "AUTH_DISABLED=1 turns sign-in off for everyone, so it can't be used with a public PUBLIC_APP_URL. Remove one of them.";
}
