/** Whether a page on another origin is asking to change something here. */
export function isForeignWrite(req: {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
}): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return false;
  // The auth server checks origins itself, and its token endpoints take any.
  if (new URL(req.url).pathname.startsWith("/api/auth/")) return false;
  // Browsers send Origin on every write; other clients (scripts, curl) don't, and
  // no page can make them act with a visitor's cookie.
  const origin = req.headers.get("origin");
  if (origin === null) return false;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return true; // "null": a sandboxed or local page
  }
  // The host the visitor asked for, or the configured public one behind a proxy
  // that rewrites it.
  const own = [req.headers.get("host"), publicHost()];
  return !own.includes(host);
}

/** The answer to such a request, or null when it may go on. */
export function foreignWriteRefusal(req: Parameters<typeof isForeignWrite>[0]): Response | null {
  return isForeignWrite(req) ? Response.json({ error: "cross_origin" }, { status: 403 }) : null;
}

function publicHost(): string | null {
  try {
    return new URL(process.env.PUBLIC_APP_URL ?? "").host;
  } catch {
    return null;
  }
}
