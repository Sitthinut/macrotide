import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A session history that behaves the way Chromium does (measured in the app):
// back()/go() land later, at the index they targeted when called, firing ONE
// popstate however far they go; a pushState made while one is pending is lost
// when it lands; and a traversal with nowhere to go does nothing at all.
class FakeHistory {
  entries: unknown[] = [{ base: true }];
  index = 0;
  private pending: { target: number; pushedSince: boolean } | null = null;
  /** Lose the next traversal, as if it had nowhere to go. */
  dropNextTraversal = false;
  constructor(private readonly fire: (state: unknown) => void) {}
  get length() {
    return this.entries.length;
  }
  get state() {
    return this.entries[this.index];
  }
  get busy() {
    return this.pending !== null;
  }
  pushState(state: unknown) {
    this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push(state);
    this.index += 1;
    if (this.pending) this.pending.pushedSince = true;
  }
  replaceState(state: unknown) {
    this.entries[this.index] = state;
  }
  go(delta: number) {
    const target = Math.max(0, Math.min(this.entries.length - 1, this.index + delta));
    if (target === this.index) return;
    if (this.dropNextTraversal) {
      this.dropNextTraversal = false;
      return;
    }
    this.pending = { target, pushedSince: false };
    setTimeout(() => this.land(), 0);
  }
  back() {
    this.go(-1);
  }
  private land() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.index = p.target;
    if (p.pushedSince) this.entries.length = p.target + 1;
    this.fire(this.state);
  }
}

type BackStack = typeof import("./back-stack");

let history: FakeHistory;
let nav: BackStack;
/** Wait until no traversal is pending: one that lands can start another (the app reclaiming
 * a released entry), which a fixed wait would cut short on a busy machine. */
const settle = async () => {
  do await new Promise((r) => setTimeout(r, 5));
  while (history.busy);
};

let listeners: ((e: { state: unknown }) => void)[] = [];

/** Load the page: a fresh module (and listener) over the same session history. */
async function load() {
  listeners = [];
  vi.resetModules();
  nav = await import("./back-stack");
}

beforeEach(async () => {
  history = new FakeHistory((state) => {
    for (const l of listeners) l({ state });
  });
  vi.stubGlobal("window", {
    history,
    addEventListener: (_type: string, fn: (e: { state: unknown }) => void) => listeners.push(fn),
  });
  await load();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Open a layer, recording when Back closes it. */
function open(name: string, closed: string[]) {
  return nav.pushBackLayer(() => closed.push(name));
}

describe("back stack", () => {
  it("Back closes the top layer, and a programmatic close reclaims its entry", async () => {
    const closed: string[] = [];
    open("screen", closed);
    const releaseSheet = open("sheet", closed);
    expect(history.index).toBe(2);

    releaseSheet();
    await settle();
    expect(history.index).toBe(1);
    expect(closed).toEqual([]);

    history.back();
    await settle();
    expect(closed).toEqual(["screen"]);
  });

  it("keeps one entry per layer when a sheet hands off to the next in one commit", async () => {
    const closed: string[] = [];
    open("templates", closed);
    const releaseChooser = open("add-custom", closed);

    // "Start building": the chooser closes and the template sheet opens together.
    releaseChooser();
    open("template-sheet", closed);
    await settle();
    expect(history.index).toBe(2);

    history.back(); // Cancel / Back closes the sheet ...
    await settle();
    expect(closed).toEqual(["template-sheet"]);

    history.back(); // ... and the next Back still leaves Templates.
    await settle();
    expect(closed).toEqual(["template-sheet", "templates"]);
  });

  it("still answers Back after a whole detail stack closes at once", async () => {
    const closed: string[] = [];
    open("screen", closed);
    open("detail-1", closed);
    open("detail-2", closed);

    nav.releaseTopLayers(2);
    await settle();
    expect(history.index).toBe(1);

    history.back();
    await settle();
    expect(closed).toEqual(["screen"]);
  });

  it("reclaims both entries when a sheet and its confirm close together", async () => {
    const closed: string[] = [];
    open("detail", closed);
    const releaseSheet = open("sheet", closed);
    const releaseConfirm = open("discard-confirm", closed);

    // "Discard changes?": the sheet's effect cleans up before the confirm's.
    releaseSheet();
    releaseConfirm();
    await settle();
    expect(history.index).toBe(1);

    history.back();
    await settle();
    expect(closed).toEqual(["detail"]);
  });

  it("leaves no entry behind for layers opened and closed in the same tick", async () => {
    const closed: string[] = [];
    open("screen", closed);
    const releaseA = open("a", closed);
    releaseA();
    // Opened while a's entry waits to be reclaimed, so it never gets one.
    const releaseB = open("b", closed);
    releaseB();
    await settle();
    expect(history.index).toBe(1);

    history.back();
    await settle();
    expect(closed).toEqual(["screen"]);
  });

  it("drops every layer on a root-tab switch and opens the next one cleanly", async () => {
    const closed: string[] = [];
    open("screen", closed);
    open("sheet", closed);

    nav.clearBackLayers();
    open("next-screen", closed);
    await settle();
    expect(history.index).toBe(1);

    history.back();
    await settle();
    expect(closed).toEqual(["next-screen"]);
  });

  it("still answers Back after a reload leaves this app's entries in history", async () => {
    const closed: string[] = [];
    open("screen", closed);
    open("sheet", closed);
    await load(); // reloaded with the sheet open: its entry is still current

    open("account", closed);
    history.back();
    await settle();
    expect(closed).toEqual(["account"]);
  });

  it("keeps every entry tracked when a traversal never lands", async () => {
    const closed: string[] = [];
    open("screen", closed);
    const releaseA = open("a", closed);
    const releaseB = open("b", closed);

    // Both close as the next opens, and the step back over the first is lost.
    history.dropNextTraversal = true;
    releaseB();
    releaseA();
    open("c", closed);
    await new Promise((r) => setTimeout(r, 1100));

    history.back();
    await settle();
    expect(closed).toEqual(["c"]);

    history.back();
    await settle();
    expect(closed).toEqual(["c", "screen"]);
  });
});
