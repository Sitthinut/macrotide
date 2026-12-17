"use client";

// Browser-history integration so hardware/gesture Back (Android, iOS edge-swipe)
// and the desktop Back button dismiss the top UI layer — an open modal/sheet
// first, then a drill-in screen — the way a native app behaves. The app's
// navigation is otherwise pure React state (components/App.tsx); this maps each
// transient layer onto exactly one browser-history entry without changing the
// URL (pushState with no url keeps the current path).
//
// Model: every open layer owns ONE history entry, stamped with the layer's
// sequence number and this page load, and registers a `close`.
//   • Back (hardware or goBack) → popstate lands on an entry → every layer whose
//     entry sat above it closes (normally just the top one). An entry from an
//     earlier page load (history state survives a reload) counts as below them all.
//   • Programmatic close (✕ / overlay / Escape / submit / unmount) → release()
//     drops the layer and marks its entry released. Released entries on top of
//     history are reclaimed in one traversal; its popstate lands on the entry
//     below, where nothing is left to close, so no echo needs swallowing. A
//     released entry with a live layer above it waits, and goes with that layer.
//
// History writes are batched to the end of the current task. A browser applies
// history.back() asynchronously, and a pushState issued before it lands can be
// lost (Chromium drops the pushed entry), which would leave history one entry
// short of the layers: the next Back would then go nowhere. So when one layer is
// released and another opened in the same commit (a sheet handing off to the
// next), the new layer takes over the released entry with replaceState and no
// traversal happens. Layers opened while a traversal is in flight get their
// entries once it lands. Bottom-tab switches are roots (they don't stack):
// clearBackLayers() drops every open layer.

import { useEffect, useRef, useState } from "react";

type Layer = { seq: number; close: () => void; pushed: boolean; released: boolean };

/** Open layers, bottom to top. */
const stack: Layer[] = [];
/** The layers that own a history entry, in history order (open or released). */
const entries: Layer[] = [];
let seqCounter = 0;
/** Our own history traversal is in flight; history writes wait for it to land. */
let traversing = false;
/** The last traversal never landed: don't retry it until something else changes. */
let stalled = false;
let traverseTimer: ReturnType<typeof setTimeout> | undefined;
let flushScheduled = false;
let listening = false;

/** Tells this page load's entries from those an earlier load left in history. */
const LOAD_ID = Math.random().toString(36).slice(2);

/** If a traversal never reports back (it had nowhere to go), stop waiting for it. */
const TRAVERSE_TIMEOUT_MS = 1000;

const stampOf = (seq: number) => ({ mtLayer: seq, mtLoad: LOAD_ID });

// The layer an entry belongs to, or 0 for one that isn't this load's.
const seqOf = (state: unknown): number => {
  const s = state as { mtLayer?: unknown; mtLoad?: unknown } | null;
  return s?.mtLoad === LOAD_ID && typeof s.mtLayer === "number" ? s.mtLayer : 0;
};

function onPopState(e: PopStateEvent) {
  if (traversing) {
    traversing = false;
    clearTimeout(traverseTimer);
  }
  stalled = false;
  // Entries above the one landed on are forward history now; their layers close.
  // After our own traversal those are already gone, so nothing closes.
  const landed = seqOf(e.state);
  while (entries.length > 0 && entries[entries.length - 1].seq > landed) entries.pop();
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (!top.pushed || top.seq <= landed) break;
    stack.pop();
    top.close();
  }
  flush();
}

function ensureListening() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("popstate", onPopState);
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    flush();
  });
}

function traverse(delta: number) {
  traversing = true;
  clearTimeout(traverseTimer);
  traverseTimer = setTimeout(() => {
    // Nothing moved, so the released entries are all still in history (and still
    // tracked): leave them be, and give any waiting layer an entry of its own.
    traversing = false;
    stalled = true;
    flush();
  }, TRAVERSE_TIMEOUT_MS);
  window.history.go(-delta);
}

function writeEntry(layer: Layer, replace: boolean) {
  layer.pushed = true;
  entries.push(layer);
  if (replace) window.history.replaceState(stampOf(layer.seq), "");
  else window.history.pushState(stampOf(layer.seq), "");
}

// Bring history in line with the stack: reclaim released entries on top, then
// give each layer opened since its entry. Unpushed layers are always on top.
function flush() {
  if (typeof window === "undefined" || traversing) return;
  let released = 0;
  while (released < entries.length && entries[entries.length - 1 - released].released) {
    released += 1;
  }
  const unpushed = stack.filter((l) => !l.pushed);
  if (released > 0 && !stalled) {
    if (unpushed.length === 0) {
      traverse(released);
      return;
    }
    if (released > 1) {
      // Step back to the lowest released entry, then let the new layers reuse it.
      traverse(released - 1);
      return;
    }
    entries.pop();
    unpushed.forEach((l, i) => {
      writeEntry(l, i === 0);
    });
    return;
  }
  for (const l of unpushed) writeEntry(l, false);
}

function releaseLayer(layer: Layer) {
  const idx = stack.lastIndexOf(layer);
  if (idx === -1) return false; // already closed by Back
  stack.splice(idx, 1);
  if (layer.pushed) layer.released = true;
  return true;
}

// Register an open layer. Gives it a history entry and returns release(), which
// the caller MUST run when the layer closes by any non-Back means so the entry is
// reclaimed. Calling release() after a Back-driven close is a no-op.
export function pushBackLayer(close: () => void): () => void {
  ensureListening();
  if (typeof window === "undefined") return () => {};
  const layer: Layer = { seq: ++seqCounter, close, pushed: false, released: false };
  stack.push(layer);
  const idle = !traversing && !flushScheduled;
  if (idle && !entries[entries.length - 1]?.released) writeEntry(layer, false);
  else scheduleFlush();
  return function release() {
    if (!releaseLayer(layer)) return;
    stalled = false;
    scheduleFlush();
  };
}

// Reclaim every open layer's history entry at once — used by a root-tab switch
// that abandons an open drill-in (tabs are roots; they don't stack).
export function clearBackLayers(): void {
  if (typeof window === "undefined") return;
  releaseTopLayers(stack.length);
}

// Reclaim the TOP `n` layers in one traversal — for a modal-as-page stack closing
// all its levels at once (the detail-stack ✕). Deeper layers (an underlying screen
// drill-in) stay.
export function releaseTopLayers(n: number): void {
  if (typeof window === "undefined" || n <= 0) return;
  for (const layer of stack.slice(Math.max(0, stack.length - n))) releaseLayer(layer);
  stalled = false;
  scheduleFlush();
}

// Hook form for components with an `open` boolean (the Modal primitive). Pushes
// a layer while open; routes Back to the latest onClose via a ref so an inline
// onClose identity change doesn't churn the history entry. Back uses up the
// layer, so if onClose keeps the component open (it asks to confirm first, or is
// busy saving) the layer is pushed again and the next Back reaches it too.
export function useBackDismiss(open: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [backs, setBacks] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `backs` re-runs the effect after a Back.
  useEffect(() => {
    if (!open) return;
    return pushBackLayer(() => {
      setBacks((n) => n + 1);
      closeRef.current();
    });
  }, [open, backs]);
}
