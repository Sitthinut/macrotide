"use client";

// RulesSheet — create or edit a target made of rules. It opens on the one rule most people
// want, a stocks share with limits; parts with groups of funds and reserved cash are added
// as needed. How single holdings are sorted and counted is set on the Portfolio screen and
// kept here as it is.

import { useEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { SymbolCombobox } from "@/components/portfolio/SymbolCombobox";
import { FormRow } from "@/components/ui/FormRow";
import { mergeWithHoldings, type TickerSuggestion } from "@/lib/data/known-holdings";
import { useHoldings, usePortfolioNames, useSymbolLabels } from "@/lib/fetchers/portfolio";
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
    <label className="rule-field">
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

/** What a group takes, as chips, then a button that opens one field for a fund or an index. */
function Members({
  group,
  name,
  members,
  pool,
  codes,
  onChange,
}: {
  group: GroupDraft;
  name: string;
  /** What is in the group so far, each with how to take it out. */
  members: { key: string; label: string; without: Partial<GroupDraft> }[];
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

  const chips = members.map((m) => (
    <span key={m.key} className="chip chip--removable" data-static>
      {m.label}
      <button
        type="button"
        aria-label={`Remove ${m.label}`}
        onClick={() => onChange({ ...group, ...m.without })}
      >
        <Icon name="close" size={12} />
      </button>
    </span>
  ));
  if (!open)
    return (
      <div className="rule-choices">
        {chips}
        <button
          ref={button}
          type="button"
          className="chip chip--add"
          aria-label={`Add a fund or index to ${name}`}
          onClick={() => setOpen(true)}
        >
          <Icon name="plus" size={11} /> Add fund or index
        </button>
      </div>
    );
  const add = (next: GroupDraft) => {
    onChange(next);
    setOpen(false);
  };
  const typed = group.typed.trim() !== "";
  return (
    <>
      {chips.length > 0 && <div className="rule-choices">{chips}</div>}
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
    </>
  );
}

export function RulesSheet({ open, model, onClose, onSaved }: RulesSheetProps) {
  const [name, setName] = useState("");
  const [tagline, setTagline] = useState("");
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
    setTagline(model?.tagline ?? "");
    setDraft(d);
    setInitial(JSON.stringify([model?.name ?? "", model?.tagline ?? "", d]));
    setError(null);
    setSubmitting(false);
    setConfirmDiscard(false);
  }, [open]);

  const { data: holdings } = useHoldings();
  const portfolioName = usePortfolioNames();
  const labels = useSymbolLabels();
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
  const dirty = open && JSON.stringify([name, tagline, draft]) !== initial;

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
          body: JSON.stringify({
            name: name.trim(),
            tagline: tagline.trim() || null,
            rules: made.rules,
          }),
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
    f.bucketId
      ? `${f.code} in ${portfolioName(f.bucketId) ?? "a deleted portfolio"}`
      : labels.label(f.code);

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

          <FormRow label="Tagline" htmlFor="rs-tagline" hint="Optional one-liner.">
            <input
              id="rs-tagline"
              className="sheet-input"
              value={tagline}
              onChange={(e) => setTagline(e.target.value)}
              placeholder="Mostly stocks, with cash kept aside"
              maxLength={500}
            />
          </FormRow>

          <FormRow
            label="Stocks"
            hint="In % of everything that counts. The rest is bonds and cash to invest."
          >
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
                <div className="rule-part__head">
                  <label className="rule-field">
                    <span>Part</span>
                    <input
                      className="sheet-input"
                      value={p.name}
                      aria-label={`Name of part ${at + 1}`}
                      placeholder="Name this part, e.g. World stocks"
                      maxLength={80}
                      onChange={(e) => setPart(p.key, { name: e.target.value })}
                    />
                  </label>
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
                          <label className="rule-field">
                            <span>Group</span>
                            <input
                              className="sheet-input"
                              value={g.name}
                              aria-label={`Name of group ${gi + 1} in ${partName}`}
                              placeholder="e.g. US"
                              maxLength={80}
                              onChange={(e) => setGroup(p, g.key, { name: e.target.value })}
                            />
                          </label>
                          <NumberField
                            label="% of part"
                            name={`${groupName} share of ${partName}, in percent`}
                            value={g.pct}
                            onChange={(v) => setGroup(p, g.key, { pct: v })}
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
                        group={g}
                        name={groupName}
                        members={[
                          ...g.funds.map((f, x) => ({
                            key: JSON.stringify(f),
                            label: fundLabel(f),
                            without: { funds: g.funds.filter((_, y) => y !== x) },
                          })),
                          ...g.indexes.map((i, x) => ({
                            key: `index:${i}`,
                            label: `Tracks ${i}`,
                            without: { indexes: g.indexes.filter((_, y) => y !== x) },
                          })),
                        ]}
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

                {split && (
                  <div className="rule-part__terms">
                    <div className="rule-fields">
                      <NumberField
                        label="Give or take"
                        name={`How far each group of ${partName} may be from its share, in percent`}
                        value={p.band}
                        onChange={(v) => setPart(p.key, { band: v })}
                      />
                    </div>
                    <div className="rule-part__hint">
                      In %, how far each group may be above or below its share of this part.
                    </div>
                  </div>
                )}

                <div className="rule-part__terms">
                  <div className="rule-fields">
                    <NumberField
                      label="Lowest"
                      name={`Lowest share of everything for ${partName}, in percent`}
                      value={p.min}
                      onChange={(v) => setPart(p.key, { min: v })}
                    />
                    <NumberField
                      label="Highest"
                      name={`Highest share of everything for ${partName}, in percent`}
                      value={p.max}
                      onChange={(v) => setPart(p.key, { max: v })}
                    />
                    <NumberField
                      label="Any one holding"
                      name={`Most for any one holding in ${partName}, in percent of everything`}
                      value={p.maxHolding}
                      onChange={(v) => setPart(p.key, { maxHolding: v })}
                    />
                  </div>
                  <div className="rule-part__hint">
                    {split
                      ? "Optional limits for the whole part, in % of everything that counts."
                      : "In % of everything that counts. Fill in the limits you want checked."}
                  </div>
                </div>
              </div>
            );
          })}

          {draft.reserve !== null && (
            <FormRow
              label="Reserved cash"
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
                  aria-label="Remove reserved cash"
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
                <Icon name="plus" size={13} /> Add reserved cash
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
