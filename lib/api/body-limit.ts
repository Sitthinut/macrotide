/**
 * Plenty for a plan, a journal entry or a few thousand ledger rows. Screenshot import,
 * broker sync and connected apps take more and cap it themselves (lib/api/read-json-body.ts);
 * proxy.ts leaves them out.
 */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Why a write's body is refused before any route reads it, or null. */
export function bodyProblem(req: {
  method: string;
  headers: { get(name: string): string | null };
}): { status: number; error: string } | null {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return null;
  const declared = req.headers.get("content-length");
  // Browsers state the length. Without one it passes here, since a proxy in front
  // may send even an empty body that way, and Next cuts it at the same size
  // (`proxyClientMaxBodySize` in next.config.ts).
  if (declared === null) return null;
  const size = Number(declared);
  return Number.isFinite(size) && size <= MAX_BODY_BYTES
    ? null
    : { status: 413, error: "too_large" };
}
