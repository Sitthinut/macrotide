// Read a request's body with a size cap. Route handlers have no default body
// limit, so a large body would otherwise be buffered and parsed whole.

export type JsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "too_large" | "bad_json" };

/** The body's bytes (empty when there is none), or null past `maxBytes`. */
async function readBytes(req: Request, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) return Buffer.alloc(0);

  // The declared length can be absent or wrong, so count the bytes as they arrive.
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req: Request, maxBytes: number): Promise<JsonBodyResult> {
  const bytes = await readBytes(req, maxBytes);
  if (bytes === null) return { ok: false, reason: "too_large" };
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
