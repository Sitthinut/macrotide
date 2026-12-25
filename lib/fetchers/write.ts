"use client";

/** Fired on `window` when a save was refused for lack of room; `detail` is what to tell the user. */
export const NO_ROOM_EVENT = "macrotide:no-room";

/**
 * `fetch` for a request that saves something. When there is no room to save it, the
 * reason is shown over whatever screen asked (NoRoomDialog), so each form only has to
 * handle the response as it does any other failure.
 */
export async function writeFetch(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status === 413 || res.status === 503) {
    const body = (await res
      .clone()
      .json()
      .catch(() => null)) as { error?: string; message?: string } | null;
    if ((body?.error === "storage_full" || body?.error === "database_full") && body.message)
      window.dispatchEvent(new CustomEvent(NO_ROOM_EVENT, { detail: body.message }));
  }
  return res;
}
