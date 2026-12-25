// Read a request's body with a size cap. Route handlers have no default body
// limit, so a large body would otherwise be buffered and parsed whole. Large ones are
// also limited in how many are held at once and how long they may take to arrive.
import { getDbContext } from "@/lib/db/context";
import { BusyError, nextTurn, SlowBodyError } from "./work-turns";

/** From here a body counts as large. A chat without pictures, or a usual sync, is well under. */
const LARGE_BODY_BYTES = 2 * 1024 * 1024;
/** Large bodies one caller may have arriving: a chat with pictures, a sync and a spare. */
export const MAX_LARGE_PER_CALLER = 3;
/** The same for everyone together, which bounds the memory they take. */
export const MAX_LARGE = 20;
/** Longest any body may take to arrive: a 25 MB sync over a slow phone connection. */
export const BODY_TIMEOUT_MS = 2 * 60_000;

// On globalThis because Next bundles each route separately, and they share one memory.
const store = globalThis as unknown as { __macrotideLargeBodies?: Map<string, number> };
store.__macrotideLargeBodies ??= new Map();
const large = store.__macrotideLargeBodies;

/** Take a place for a large body; returns the call that gives it back. */
function holdLargeBody(): () => void {
  const { userId, sessionId } = getDbContext();
  const caller = userId ?? sessionId;
  const mine = large.get(caller) ?? 0;
  let all = 0;
  for (const n of large.values()) all += n;
  if (mine >= MAX_LARGE_PER_CALLER || all >= MAX_LARGE) throw new BusyError(10_000);
  large.set(caller, mine + 1);
  return () => {
    const left = (large.get(caller) ?? 1) - 1;
    if (left > 0) large.set(caller, left);
    else large.delete(caller);
  };
}

export type JsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "too_large" | "bad_json" };

/** The body's bytes (empty when there is none), or null past `maxBytes`. */
async function readBytes(
  req: Request,
  maxBytes: number,
  timeoutMs = BODY_TIMEOUT_MS,
): Promise<Buffer | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) return Buffer.alloc(0);

  // The declared length can be absent or wrong, so count the bytes as they arrive.
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let release: (() => void) | undefined;
  let late = false;
  // Cancelling ends the read below as if the body were over.
  const timer = setTimeout(() => {
    late = true;
    reader.cancel().catch(() => {});
  }, timeoutMs);
  try {
    if (declared > LARGE_BODY_BYTES) release = holdLargeBody();
    for (;;) {
      const { done, value } = await reader.read();
      if (late) throw new SlowBodyError();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      if (size > LARGE_BODY_BYTES) release ??= holdLargeBody();
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  } finally {
    clearTimeout(timer);
    release?.();
  }
}

export async function readJsonBody(req: Request, maxBytes: number): Promise<JsonBodyResult> {
  const bytes = await readBytes(req, maxBytes);
  if (bytes === null) return { ok: false, reason: "too_large" };
  if (bytes.length > LARGE_BODY_BYTES) await nextTurn(); // decoding it takes a while
  try {
    // TextDecoder drops a leading byte-order mark, as req.json() does.
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, reason: "bad_json" };
  }
}

export type FormBodyResult =
  | { ok: true; value: FormData }
  | { ok: false; reason: "too_large" | "bad_form" };

/** A multipart form, read with the same cap. */
export async function readFormBody(req: Request, maxBytes: number): Promise<FormBodyResult> {
  const bytes = await readBytes(req, maxBytes);
  if (bytes === null) return { ok: false, reason: "too_large" };
  try {
    const form = new Response(new Uint8Array(bytes), {
      headers: { "content-type": req.headers.get("content-type") ?? "" },
    });
    return { ok: true, value: await form.formData() };
  } catch {
    return { ok: false, reason: "bad_form" };
  }
}
