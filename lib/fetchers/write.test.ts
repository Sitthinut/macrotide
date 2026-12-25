import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_ROOM_EVENT, writeFetch } from "./write";

afterEach(() => vi.unstubAllGlobals());

/** What the user is told after a save is answered with this. */
async function toldAfter(status: number, body: unknown): Promise<string[]> {
  const window = new EventTarget();
  const told: string[] = [];
  window.addEventListener(NO_ROOM_EVENT, (e) => told.push((e as CustomEvent<string>).detail));
  vi.stubGlobal("window", window);
  vi.stubGlobal("fetch", async () => Response.json(body, { status }));
  const res = await writeFetch("/x", { method: "POST" });
  expect(await res.json()).toEqual(body); // still readable by whoever asked
  return told;
}

describe("saving", () => {
  it("says why when there is no room", async () => {
    expect(await toldAfter(413, { error: "storage_full", message: "Full." })).toEqual(["Full."]);
    expect(await toldAfter(503, { error: "database_full", message: "Later." })).toEqual(["Later."]);
  });

  it("leaves everything else to the form", async () => {
    expect(await toldAfter(413, { error: "too_large" })).toEqual([]);
    expect(await toldAfter(200, { ok: true })).toEqual([]);
  });
});
