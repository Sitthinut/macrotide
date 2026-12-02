import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmedAsSomeoneElse, startConfirming } from "./confirming";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => kept.set(k, v),
      removeItem: (k: string) => kept.delete(k),
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("coming back from confirming with Google", () => {
  it("notices another account, once", () => {
    startConfirming("alice");
    expect(confirmedAsSomeoneElse("bob")).toBe(true);
    expect(confirmedAsSomeoneElse("bob")).toBe(false);
  });

  it("carries on as the same user, or when nothing was being confirmed", () => {
    startConfirming("alice");
    expect(confirmedAsSomeoneElse("alice")).toBe(false);
    expect(confirmedAsSomeoneElse("bob")).toBe(false);
  });
});
