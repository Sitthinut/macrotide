"use client";

// RulesSheet — create or edit a target made of rules. It opens on the one rule most people
// want, a stocks share with limits; parts with groups of funds and a cash reserve are added
// as needed. How single holdings are sorted and counted is set on the Portfolio screen and
// kept here as it is.

import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { SymbolCombobox } from "@/components/portfolio/SymbolCombobox";
import { FormRow } from "@/components/ui/FormRow";
import { mergeWithHoldings, type TickerSuggestion } from "@/lib/data/known-holdings";
import { useHoldings, usePortfolioNames } from "@/lib/fetchers/portfolio";
import { writeFetch } from "@/lib/fetchers/write";
import {
  blankDraft,
  blankGroup,
  blankPart,
  draftOf,
  type GroupDraft,
  type PartDraft,
  type RulesDraft,
  rulesOfDraft,
  withFund,
  withIndex,
  withStocks,
  withTyped,
} from "@/lib/portfolio/rules-draft";
import type { ModelPortfolio } from "@/lib/static/types";

export interface RulesSheetProps {
  open: boolean;
  /** The target to edit; null opens a sheet that creates one. */
  model: ModelPortfolio | null;
  onClose: () => void;
  onSaved: (id: string) => void | Promise<void>;
}

function NumberField({
  label,
  name,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  /** The whole name for a screen reader, when the label alone could be any part's. */
  name: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label>
      <span>{label}</span>
      <input
        className="sheet-input"
        inputMode="decimal"
        value={value}
        placeholder={placeholder}
        aria-label={name}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/** The chips of a list, each with a button to take it out. */
function Members({
  items,
  onRemove,
}: {
  items: { key: string; label: string }[];
  onRemove: (at: number) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="rule-choices">
      {items.map((m, i) => (
        <button
          key={m.key}
          type="button"
          className="chip"
          aria-label={`Remove ${m.label}`}
          onClick={() => onRemove(i)}
        >
          {m.label} <Icon name="close" size={10} />
        </button>
      ))}
    </div>
  );
}

/** One button that opens one field for a fund or an index, and closes again once it is added. */
function AddMember({
  group,
  name,
  pool,
  codes,
  onChange,
}: {
  group: GroupDraft;
  name: string;
  pool: TickerSuggestion[];
  codes: readonly string[];
  onChange: (next: GroupDraft) => void;
}) {
  const [open, setOpen] = useState(false);
  const field = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) field.current?.querySelector("input")?.focus();
    else if (wasOpen.current) button.current?.focus();
    wasOpen.current = open;
  }, [open]);

  if (!open)
    return (
      <button
        ref={button}
        type="button"
        className="rec-add-row"
        aria-label={`Add a fund or index to ${name}`}
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" size={13} /> Add fund or index
      </button>
    );
  const add = (next: GroupDraft) => {
    onChange(next);
    setOpen(false);
  };
  const typed = group.typed.trim() !== "";
  return (
    <div ref={field} className="rule-add">
      <SymbolCombobox
        value={group.typed}
        pool={pool}
        label={`Fund code or index for ${name}`}
        placeholder="Fund code or index name"
        onChange={(text) => onChange({ ...group, typed: text })}
        onPick={(s) => add(withFund(group, s.ticker, s.quoteSource))}
        onPickIndex={(index) => add(withIndex(group, index))}
        onEnter={() => add(withTyped(group, codes))}
      />
      <button
        type="button"
        className="icon-btn"
        aria-label={typed ? `Add ${group.typed.trim()}` : "Close without adding"}
        onClick={() => add(withTyped(group, codes))}
      >
        <Icon name={typed ? "check" : "close"} size={13} />
      </button>
    </div>
  );
}

export function RulesSheet({ open, model, onClose, onSaved }: RulesSheetProps) {
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<RulesDraft>(blankDraft);
  const [initial, setInitial] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // Not keyed on `model`: a list refresh while the sheet is open must not clobber edits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only on the open transition
  useEffect(() => {
    if (!open) return;
    const d = model?.rules ? draftOf(model.rules) : blankDraft();
    setName(model?.name ?? "");
    setDraft(d);
    setInitial(JSON.stringify([model?.name ?? "", d]));
    setError(null);
    setSubmitting(false);
    setConfirmDiscard(false);
  }, [open]);

  const { data: holdings } = useHoldings();
  const portfolioName = usePortfolioNames();
  const pool = useMemo(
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
  const codes = useMemo(() => pool.map((s) => s.ticker), [pool]);
  const dirty = open && JSON.stringify([name, draft]) !== initial;

  const setPart = (key: string, patch: Partial<PartDraft>) =>
    setDraft((d) => ({
      ...d,
      parts: d.parts.map((p) => (p.key === key ? { ...p, ...patch } : p)),
    }));
  const setGroup = (part: PartDraft, key: string, patch: Partial<GroupDraft>) =>
    setPart(part.key, {
      groups: part.groups.map((g) => (g.key === key ? { ...g, ...patch } : g)),
    });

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
    const made = rulesOfDraft(draft, model?.rules, codes);
    if ("problem" in made) {
      setError(made.problem);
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
          body: JSON.stringify({ name: name.trim(), rules: made.rules }),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok)
        throw new Error(
          typeof body?.message === "string"
            ? body.message
            : res.status === 404
              ? "This template no longer exists, so it couldn't be saved."
              : "Couldn't save the template. Check the rules and try again.",
        );
      await onSaved(body.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the template.");
    } finally {
      setSubmitting(false);
    }
  };

  const fundLabel = (f: GroupDraft["funds"][number]) =>
    f.bucketId ? `${f.code} in ${portfolioName(f.bucketId) ?? "a deleted portfolio"}` : f.code;

  return (
    <>
      <Modal open={open} onClose={requestClose} variant="form" labelledBy="rs-title">
        <Modal.Header
          title={model ? "Edit template" : "New template"}
          subtitle="Shares and limits that any fitting fund can meet."
          id="rs-title"
        />
        <Modal.Body gap={18}>
          <FormRow label="Name" htmlFor="rs-name">
            <input
              id="rs-name"
              className="sheet-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My long-term mix"
              maxLength={200}
            />
          </FormRow>

          <FormRow label="Stocks" hint="In % of everything. The rest is bonds and cash to invest.">
            <div className="rule-fields">
              <NumberField
                label="Target"
                name="Stocks target, in percent"
                value={draft.stocks}
                placeholder="80"
                onChange={(v) => setDraft((d) => withStocks(d, v))}
              />
              <NumberField
                label="Lowest"
                name="Lowest stocks share, in percent"
                value={draft.min}
                onChange={(v) => setDraft((d) => ({ ...d, min: v, limitsTouched: true }))}
              />
              <NumberField
                label="Highest"
                name="Highest stocks share, in percent"
                value={draft.max}
                onChange={(v) => setDraft((d) => ({ ...d, max: v, limitsTouched: true }))}
              />
            </div>
          </FormRow>

          {draft.parts.map((p, at) => {
            const split = p.groups.length > 1;
            const partName = p.name.trim() || `Part ${at + 1}`;
            return (
              <div key={p.key} className="card-soft">
                <div className="row between" style={{ gap: 8, marginBottom: 10 }}>
                  <input
                    className="sheet-input"
                    value={p.name}
                    aria-label={`Name of part ${at + 1}`}
                    placeholder="Name this part, e.g. World stocks"
                    maxLength={80}
                    onChange={(e) => setPart(p.key, { name: e.target.value })}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove ${partName}`}
                    onClick={() =>
                      setDraft((d) => ({ ...d, parts: d.parts.filter((x) => x.key !== p.key) }))
                    }
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </div>

                {p.groups.map((g, gi) => {
                  const groupName = split ? g.name.trim() || `Group ${gi + 1}` : partName;
                  return (
                    <div key={g.key} className="rule-group">
                      {split && (
                        <div className="rule-group__head">
                          <input
                            className="sheet-input"
                            value={g.name}
                            aria-label={`Name of group ${gi + 1} in ${partName}`}
                            placeholder="Group, e.g. US"
                            maxLength={80}
                            onChange={(e) => setGroup(p, g.key, { name: e.target.value })}
                          />
                          <input
                            className="sheet-input"
                            inputMode="decimal"
                            value={g.pct}
                            aria-label={`${groupName} share of ${partName}, in percent`}
                            placeholder="%"
                            onChange={(e) => setGroup(p, g.key, { pct: e.target.value })}
                          />
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Remove ${groupName}`}
                            onClick={() =>
                              setPart(p.key, { groups: p.groups.filter((x) => x.key !== g.key) })
                            }
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </div>
                      )}
                      <Members
                        items={[
                          ...g.funds.map((f) => ({
                            key: JSON.stringify(f),
                            label: fundLabel(f),
                          })),
                          ...g.indexes.map((i) => ({ key: `index:${i}`, label: `Tracks ${i}` })),
                        ]}
                        onRemove={(i) =>
                          setGroup(
                            p,
                            g.key,
                            i < g.funds.length
                              ? { funds: g.funds.filter((_, x) => x !== i) }
                              : { indexes: g.indexes.filter((_, x) => x !== i - g.funds.length) },
                          )
                        }
                      />
                      <AddMember
                        group={g}
                        name={groupName}
                        pool={pool}
                        codes={codes}
                        onChange={(next) => setGroup(p, g.key, next)}
                      />
                    </div>
                  );
                })}
                <button
                  type="button"
                  className="rec-add-row"
                  onClick={() => setPart(p.key, { groups: [...p.groups, blankGroup()] })}
                >
                  <Icon name="plus" size={13} /> {split ? "Add group" : "Split into groups"}
                </button>

                <div
                  className={split ? "rule-fields two" : "rule-fields"}
                  style={{ marginTop: 12 }}
                >
                  {split && (
                    <NumberField
                      label="Give or take"
                      name={`How far each group of ${partName} may be from its share, in percent`}
                      value={p.band}
                      onChange={(v) => setPart(p.key, { band: v })}
                    />
                  )}
                  <NumberField
                    label="Lowest %"
                    name={`Lowest share of everything for ${partName}, in percent`}
                    value={p.min}
                    onChange={(v) => setPart(p.key, { min: v })}
                  />
                  <NumberField
                    label="Highest %"
                    name={`Highest share of everything for ${partName}, in percent`}
                    value={p.max}
                    onChange={(v) => setPart(p.key, { max: v })}
                  />
                  <NumberField
                    label="Any one fund %"
                    name={`Most for any one holding in ${partName}, in percent of everything`}
                    value={p.maxHolding}
                    onChange={(v) => setPart(p.key, { maxHolding: v })}
                  />
                </div>
                <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6 }}>
                  {split
                    ? "Each group's share is of this part, give or take the first figure. The limits are in % of everything and can be blank."
                    : "Limits are in % of everything. Fill in the ones you want checked."}
                </div>
              </div>
            );
          })}

          {draft.reserve !== null && (
            <FormRow
              label="Cash reserve"
              htmlFor="rs-reserve"
              hint="The least to keep in accounts marked Reserved, in baht."
            >
              <div className="row" style={{ gap: 8 }}>
                <input
                  id="rs-reserve"
                  className="sheet-input"
                  inputMode="decimal"
                  value={draft.reserve}
                  placeholder="100,000"
                  onChange={(e) => setDraft((d) => ({ ...d, reserve: e.target.value }))}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Remove the cash reserve"
                  onClick={() => setDraft((d) => ({ ...d, reserve: null }))}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </FormRow>
          )}

          <div>
            <button
              type="button"
              className="rec-add-row"
              onClick={() => setDraft((d) => ({ ...d, parts: [...d.parts, blankPart()] }))}
            >
              <Icon name="plus" size={13} /> Add a part with its own funds
            </button>
            {draft.reserve === null && (
              <button
                type="button"
                className="rec-add-row"
                onClick={() => setDraft((d) => ({ ...d, reserve: "" }))}
              >
                <Icon name="plus" size={13} /> Add a cash reserve
              </button>
            )}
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
            {submitting ? "Saving…" : model ? "Save changes" : "Create template"}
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
