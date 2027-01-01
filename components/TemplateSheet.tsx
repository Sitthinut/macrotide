"use client";

// TemplateSheet — create or edit one of the user's own templates in a sheet: its
// name, tagline and sleeves (symbol, label, weight). Each sleeve's type (Fund, ETF,
// Stock, Custom) is resolved against the catalog the way the Record sheet does,
// and shown read-only: a sleeve's price source doesn't apply. The figures strip
// previews the estimated return, volatility and fee as the mix changes
// (POST /api/models/estimate). A template's weights must add up to 100%.

import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { SymbolCombobox } from "@/components/portfolio/SymbolCombobox";
import { FormRow } from "@/components/ui/FormRow";
import { mergeWithHoldings, type TickerSuggestion } from "@/lib/data/known-holdings";
import { useHoldings } from "@/lib/fetchers/portfolio";
import { cachedQuoteSource, resolveQuoteSources } from "@/lib/fetchers/quote-source";
import { writeFetch } from "@/lib/fetchers/write";
import type { QuoteSource } from "@/lib/market/sources";
import { isMixComplete, mixTotal } from "@/lib/portfolio/model-figures";
import { symbolCode } from "@/lib/portfolio/symbol-label";
import type { MixSlice, ModelPortfolio } from "@/lib/static/types";

interface SleeveDraft {
  key: string;
  ticker: string;
  label: string;
  pct: string;
  color?: string;
  assetClass?: string;
  /** The symbol's type, for the read-only badge; never saved. */
  quoteSource?: QuoteSource;
}

interface Figures {
  expectedReturn: number;
  expectedVolatility: number;
  ter: number | null;
  terCoverage: number;
}

export interface TemplateSheetProps {
  open: boolean;
  /** The template to edit; null opens an empty sheet that creates one. */
  model: ModelPortfolio | null;
  onClose: () => void;
  /** Called with the saved template's id after a successful save. */
  onSaved: (id: string) => void | Promise<void>;
}

let draftSeq = 0;
const nextKey = () => `sleeve-${++draftSeq}`;
const blankSleeve = (): SleeveDraft => ({ key: nextKey(), ticker: "", label: "", pct: "" });

const toDraft = (s: MixSlice): SleeveDraft => ({
  key: nextKey(),
  ticker: s.ticker ?? "",
  label: s.label,
  pct: String(s.pct),
  color: s.color,
  assetClass: s.assetClass,
});

/** The drafts as a mix: blank rows dropped, a missing label falls back to the symbol. */
function toMix(rows: SleeveDraft[]) {
  return rows
    .filter((r) => r.ticker.trim() || r.label.trim() || r.pct.trim())
    .map((r) => ({
      label: r.label.trim() || symbolCode(r.ticker.trim()),
      pct: Number(r.pct.replace(/[%\s]/g, "")) || 0,
      ...(r.ticker.trim() ? { ticker: r.ticker.trim() } : {}),
      ...(r.color ? { color: r.color } : {}),
      ...(r.assetClass ? { assetClass: r.assetClass } : {}),
    }));
}

/** What a save would write, to tell whether the sheet has unsaved changes. */
const snapshot = (name: string, tagline: string, rows: SleeveDraft[]) =>
  JSON.stringify([name.trim(), tagline.trim(), toMix(rows)]);

/** Why the mix can't be saved yet, or null when it can. */
function mixProblem(mix: ReturnType<typeof toMix>): string | null {
  if (mix.length === 0) return "Add at least one sleeve.";
  if (mix.some((s) => !s.label)) return "Give every sleeve a symbol or a label.";
  if (mix.some((s) => !(s.pct > 0))) return "Give every sleeve a weight above 0%, or remove it.";
  if (!isMixComplete(mix)) {
    const off = Math.round((mixTotal(mix) - 100) * 10) / 10;
    return off > 0
      ? `The weights are ${off}% over 100%.`
      : `The weights are ${-off}% short of 100%.`;
  }
  return null;
}

export function TemplateSheet({ open, model, onClose, onSaved }: TemplateSheetProps) {
  const isEdit = model !== null;
  const [name, setName] = useState("");
  const [tagline, setTagline] = useState("");
  const [rows, setRows] = useState<SleeveDraft[]>([]);
  const [initial, setInitial] = useState("");
  const [figures, setFigures] = useState<Figures | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const focusKey = useRef<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  // Reset the draft on each open. Not keyed on `model`: a list refresh while the
  // sheet is open must not clobber the user's unsaved edits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only on the open transition
  useEffect(() => {
    if (!open) return;
    const n = model?.name ?? "";
    const t = model?.tagline ?? "";
    const r = model && model.mix.length > 0 ? model.mix.map(toDraft) : [blankSleeve()];
    setName(n);
    setTagline(t);
    setRows(r);
    setInitial(snapshot(n, t, r));
    setFigures(null);
    setError(null);
    setSubmitting(false);
    setConfirmDiscard(false);
  }, [open]);

  const { data: holdings } = useHoldings();
  const pool = useMemo<TickerSuggestion[]>(
    () =>
      mergeWithHoldings(
        (holdings ?? []).map((h) => ({
          ticker: h.ticker,
          englishName: h.englishName,
          quoteSource: h.quoteSource,
        })),
      ).slice(0, 200),
    [holdings],
  );

  const mix = useMemo(() => toMix(rows), [rows]);
  const total = mixTotal(mix);
  const problem = mixProblem(mix);
  const dirty = open && snapshot(name, tagline, rows) !== initial;
  const mixKey = JSON.stringify(mix.map((s) => [s.ticker ?? "", s.pct, s.assetClass ?? ""]));
  const tickerKey = rows.map((r) => r.ticker.trim().toUpperCase()).join(",");

  // Each sleeve's type from the catalog, through the resolver the Record sheet
  // uses (cached, so a symbol resolves once).
  // biome-ignore lint/correctness/useExhaustiveDependencies: tickerKey captures the symbols.
  useEffect(() => {
    if (!open) return;
    const applyCached = () =>
      setRows((prev) => {
        let changed = false;
        const next = prev.map((r) => {
          const resolved = r.ticker.trim() ? cachedQuoteSource(r.ticker) : undefined;
          // A picked or earlier-resolved type stands until the catalog says otherwise.
          if (!resolved || resolved === r.quoteSource) return r;
          changed = true;
          return { ...r, quoteSource: resolved };
        });
        return changed ? next : prev;
      });
    applyCached();
    const tickers = rows.map((r) => r.ticker).filter((t) => t.trim());
    const timer = setTimeout(() => {
      void resolveQuoteSources(tickers).then((gained) => {
        if (gained) applyCached();
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [open, tickerKey]);

  // Live estimate, debounced so typing a weight doesn't fire a request per key.
  // biome-ignore lint/correctness/useExhaustiveDependencies: mixKey captures the mix's figure inputs.
  useEffect(() => {
    if (!open || mix.length === 0) {
      setFigures(null);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      fetch("/api/models/estimate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allocation: mix }),
        signal: ctrl.signal,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((f: Figures | null) => setFigures(f))
        .catch(() => {});
    }, 300);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [open, mixKey]);

  // Move focus into a sleeve just added, so the keyboard flow continues there.
  useEffect(() => {
    const key = focusKey.current;
    if (!key) return;
    focusKey.current = null;
    rowRefs.current.get(key)?.querySelector("input")?.focus();
  });

  const update = (key: string, patch: Partial<SleeveDraft>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const addSleeve = () => {
    const row = blankSleeve();
    focusKey.current = row.key;
    setRows((prev) => [...prev, row]);
  };

  const requestClose = () => {
    if (submitting) return;
    if (dirty) setConfirmDiscard(true);
    else onClose();
  };

  const submit = async () => {
    if (!name.trim()) {
      setError("Give the template a name.");
      return;
    }
    if (problem) {
      setError(problem);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await writeFetch(
        model ? `/api/models/${encodeURIComponent(model.id)}` : "/api/models",
        {
          method: model ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: name.trim(),
            tagline: tagline.trim() || null,
            allocation: mix,
          }),
        },
      );
      if (!res.ok) {
        throw new Error(
          res.status === 404
            ? "This template no longer exists, so it couldn't be saved."
            : "Couldn't save the template. Check the sleeves and try again.",
        );
      }
      const saved = (await res.json()) as { id: string };
      await onSaved(saved.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the template.");
    } finally {
      setSubmitting(false);
    }
  };

  const fmt = (n: number | null | undefined, d: number) => (n == null ? "—" : `${n.toFixed(d)}%`);

  return (
    <>
      <Modal open={open} onClose={requestClose} variant="form" labelledBy="ts-title">
        <Modal.Header
          title={isEdit ? "Edit template" : "New template"}
          subtitle="Set each sleeve's weight; together they add up to 100%. Return, volatility and fee are estimated from the mix."
          id="ts-title"
        />
        <Modal.Body gap={14}>
          <FormRow label="Name" htmlFor="ts-name">
            <input
              id="ts-name"
              className="sheet-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My three-fund mix"
              maxLength={200}
            />
          </FormRow>

          <FormRow label="Tagline" htmlFor="ts-tagline" hint="Optional one-liner.">
            <input
              id="ts-tagline"
              className="sheet-input"
              value={tagline}
              onChange={(e) => setTagline(e.target.value)}
              placeholder="Global stocks with a bond cushion"
              maxLength={500}
            />
          </FormRow>

          <FormRow label="Sleeves">
            {/* A plain query container: the .rec-edit rows stack by its width. */}
            <div className="stat-cards-cq">
              {rows.map((r, idx) => (
                <div
                  key={r.key}
                  ref={(el) => {
                    if (el) rowRefs.current.set(r.key, el);
                    else rowRefs.current.delete(r.key);
                  }}
                  className="rec-edit is-sleeve"
                  style={idx > 0 ? { marginTop: 6 } : undefined}
                >
                  <div className="rec-field">
                    {idx === 0 && <span className="rec-label">Symbol</span>}
                    <SymbolCombobox
                      value={r.ticker}
                      quoteSource={r.quoteSource}
                      pool={pool}
                      // A sleeve's stated asset class belonged to its old symbol.
                      onChange={(text) =>
                        update(r.key, {
                          ticker: text,
                          assetClass: undefined,
                          quoteSource: undefined,
                        })
                      }
                      onPick={(s) =>
                        update(r.key, {
                          ticker: s.ticker,
                          assetClass: undefined,
                          quoteSource: s.quoteSource,
                          ...(r.label.trim() ? {} : { label: s.name ?? symbolCode(s.ticker) }),
                        })
                      }
                    />
                  </div>
                  <label className="rec-field">
                    {idx === 0 && <span className="rec-label">Label</span>}
                    <input
                      value={r.label}
                      onChange={(e) => update(r.key, { label: e.target.value })}
                      placeholder={symbolCode(r.ticker) || "e.g. Global equity"}
                      aria-label={`Sleeve ${idx + 1} label`}
                      maxLength={200}
                    />
                  </label>
                  <label className="rec-field">
                    {idx === 0 && <span className="rec-label">Weight %</span>}
                    <input
                      value={r.pct}
                      onChange={(e) => update(r.key, { pct: e.target.value })}
                      inputMode="decimal"
                      aria-label={`Sleeve ${idx + 1} weight in percent`}
                    />
                  </label>
                  <div className="rec-field">
                    {idx === 0 && (
                      <span className="rec-label" aria-hidden="true">
                        &nbsp;
                      </span>
                    )}
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove sleeve ${idx + 1}`}
                      disabled={rows.length <= 1}
                      onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <button type="button" className="rec-add-row" onClick={addSleeve}>
              <Icon name="plus" size={13} /> Add sleeve
            </button>
          </FormRow>

          <div>
            <div className="stats-strip" style={{ margin: 0 }}>
              <div>
                <div className="lbl">TOTAL</div>
                <div className="val" style={{ color: problem ? "var(--loss)" : "var(--ink)" }}>
                  {Number(total.toFixed(2))}%
                </div>
              </div>
              <div>
                <div className="lbl">RETURN</div>
                <div className="val">{fmt(figures?.expectedReturn, 1)}</div>
              </div>
              <div>
                <div className="lbl">VOL</div>
                <div className="val">{fmt(figures?.expectedVolatility, 1)}</div>
              </div>
              <div>
                <div className="lbl">TER</div>
                <div className="val">{fmt(figures?.ter, 2)}</div>
              </div>
            </div>
            <div
              aria-live="polite"
              style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6, lineHeight: 1.45 }}
            >
              {problem ??
                "Estimated from the mix using long-run assumptions per asset class, not guarantees."}
            </div>
          </div>

          {error && (
            <div
              role="alert"
              style={{
                color: "var(--loss)",
                fontSize: 12.5,
                padding: "8px 12px",
                background: "var(--loss-soft, rgba(220,38,38,0.08))",
                borderRadius: 8,
              }}
            >
              {error}
            </div>
          )}
        </Modal.Body>
        <Modal.Footer>
          <button type="button" className="btn ghost" onClick={requestClose} disabled={submitting}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={submit} disabled={submitting}>
            {submitting ? "Saving…" : isEdit ? "Save changes" : "Create template"}
          </button>
        </Modal.Footer>
      </Modal>

      <ConfirmDialog
        open={confirmDiscard}
        title="Discard changes?"
        message="Your changes to this template haven't been saved."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        onConfirm={() => {
          setConfirmDiscard(false);
          onClose();
        }}
        onCancel={() => setConfirmDiscard(false)}
      />
    </>
  );
}
