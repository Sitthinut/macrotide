import { baseURL, isLoopback } from "./base-url";

/**
 * Whether a URL's host can only be this machine or a private network: loopback, a
 * private address range, or a name public DNS doesn't serve. A tailnet name
 * (`.ts.net`) isn't one, since it can be opened to the internet.
 */
function isPrivateHost(hostname: string): boolean {
  if (isLoopback(hostname)) return true;
  const host = hostname.replace(/\.$/, "");
  if (host.startsWith("[")) return /^\[f(?:[cd][0-9a-f]{2}|e[89ab][0-9a-f]):/.test(host);
  const octets = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (octets) {
    const [a, b] = [Number(octets[1]), Number(octets[2])];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return /^[^.]+$|\.(?:localhost|local|lan|internal|home\.arpa)$/.test(host);
}

/**
 * Why this server must not start, or null. `AUTH_DISABLED=1` lets anyone who can
 * reach the app read and change everything in it, so it is for a machine only its
 * owner reaches: not for an instance that has a public address, over HTTPS or not.
 */
export function openAccessProblem(): string | null {
  if (process.env.AUTH_DISABLED !== "1") return null;
  if (isPrivateHost(new URL(baseURL()).hostname)) return null;
  return "AUTH_DISABLED=1 turns sign-in off for everyone, so it works only with a PUBLIC_APP_URL on this machine or a private network. Remove one of them.";
}
