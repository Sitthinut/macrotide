"use client";

// Sorting holdings in a target made of rules: which group each is in and, for a mixed fund,
// how much of it is stocks. One holding or many, saved together; nothing changes until then,
// and what is left blank stays to be sorted.

import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { PrivateAmount } from "@/components/PrivateAmount";
import { FormRow } from "@/components/ui/FormRow";
import { type SortBody, saveSorts } from "@/lib/fetchers/sort-target";
import { fmtTHBClean } from "@/lib/format";
import type { ToSort } from "@/lib/portfolio/evaluate-rules";

/** A group's id never has a space, so this can't be one. */
const NONE = "no group";

interface Group {
  id: string;
  name: string;
}
interface Answer {
  /** A group's id, {@link NONE}, or "" while not chosen. */
  group: string;
  stocks: string;
}
const BLANK: Answer = { group: "", stocks: "" };

/** The whole ref, since one code can be two funds, or a fund and a stock. */
const keyOf = (t: ToSort) => JSON.stringify(t.ref);
const typed = (a: Answer) => a.stocks.replace(/[%\s]/g, "");
const groupsFor = (t: ToSort, groups: readonly Group[]) =>
  t.needsGroup ? groups.filter((g) => t.candidates?.includes(g.id) ?? true) : [];
const because = (t: ToSort) =>
  t.suggestion?.because === "index" ? "the index it tracks" : "where it invests";

export function SortSheet({
  modelId,
  items,
  label,
  detailOf,
  groups,
  onClose,
}: {
  modelId: string;
  /** The holdings to ask about, as they were when it opened; null while closed. */
  items: readonly ToSort[] | null;
  label: (code: string) => string;
  detailOf: (t: ToSort) => string | undefined;
  groups: readonly Group[];
  onClose: () => void;
}) {
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const only = items?.length === 1 ? items[0] : null;

  useEffect(() => {
    if (!items) return;
    // Among many, a group filled in for them is easy to save unseen; there it is only offered.
    const group = items.length === 1 ? items[0].suggestion?.groupId : undefined;
    setAnswers(group ? { [keyOf(items[0])]: { ...BLANK, group } } : {});
    setError(null);
    setSaving(false);
  }, [items]);

  const answer = (t: ToSort) => answers[keyOf(t)] ?? BLANK;
  const change = (t: ToSort, patch: Partial<Answer>) =>
    setAnswers((all) => ({ ...all, [keyOf(t)]: { ...(all[keyOf(t)] ?? BLANK), ...patch } }));

  const submit = async () => {
    if (!items) return;
    const sorts: SortBody[] = [];
    for (const t of items) {
      const a = answer(t);
      const stocks = Number(typed(a));
      const asksGroup = groupsFor(t, groups).length > 0;
      if (typed(a) !== "" && !(stocks >= 0 && stocks <= 100))
        return setError(`${only ? "" : `${label(t.code)}: `}Give a share from 0 to 100%.`);
      if (only && asksGroup && a.group === "") return setError("Choose a group.");
      if (only && !asksGroup && typed(a) === "") return setError("Say how much of it is stocks.");
      const sort: SortBody = {
        ...(asksGroup && a.group !== ""
          ? { place: { fund: t.ref, groupId: a.group === NONE ? null : a.group } }
          : {}),
        ...(t.needsStocks && typed(a) !== "" ? { count: { fund: t.ref, stocks } } : {}),
      };
      if (sort.place || sort.count) sorts.push(sort);
    }
    if (sorts.length === 0) return setError("Sort at least one holding.");
    setSaving(true);
    setError(null);
    try {
      await saveSorts(modelId, sorts);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save this. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const groupField = (t: ToSort, id?: string) => (
    <select
      id={id}
      className="sheet-input"
      aria-label={only ? undefined : `${label(t.code)}: group`}
      value={answer(t).group}
      onChange={(e) => change(t, { group: e.target.value })}
      disabled={saving}
    >
      <option value="" disabled={only !== null}>
        Choose a group
      </option>
      {groupsFor(t, groups).map((g) => (
        <option key={g.id} value={g.id}>
          {g.name}
        </option>
      ))}
      <option value={NONE}>Not in a group</option>
    </select>
  );
  const stocksField = (t: ToSort, id?: string) => (
    <input
      id={id}
      className="sheet-input"
      aria-label={only ? undefined : `${label(t.code)}: stocks %`}
      inputMode="decimal"
      value={answer(t).stocks}
      onChange={(e) => change(t, { stocks: e.target.value })}
      placeholder={only ? "e.g. 60" : "Stocks %, e.g. 60"}
      disabled={saving}
    />
  );

  const one = (t: ToSort) => {
    const asksGroup = groupsFor(t, groups).length > 0;
    const { group } = answer(t);
    return (
      <>
        {asksGroup && (
          <FormRow
            label="Group"
            htmlFor="sort-group"
            hint={
              group === NONE
                ? "It counts in the total, but in no group."
                : group !== "" && group === t.suggestion?.groupId
                  ? `Suggested from ${because(t)}.`
                  : undefined
            }
          >
            {groupField(t, "sort-group")}
          </FormRow>
        )}
        {t.needsStocks && (
          <FormRow
            label="Stocks %"
            htmlFor="sort-stocks"
            hint={`How much of it is in stocks. A fund's fact sheet says; for gold it is 0%.${asksGroup ? " You can add it later." : ""}`}
          >
            {stocksField(t, "sort-stocks")}
          </FormRow>
        )}
      </>
    );
  };

  const row = (t: ToSort) => {
    const mine = groupsFor(t, groups);
    const fits = mine.find((g) => g.id === t.suggestion?.groupId);
    const detail = detailOf(t);
    return (
      <div key={keyOf(t)} className="sort-item">
        <div className="sort-item__what">
          <div className="rule-row__name">{label(t.code)}</div>
          <div className="rule-row__line">
            {detail && `${detail} · `}
            <PrivateAmount>{fmtTHBClean(t.value)}</PrivateAmount>
          </div>
          {fits && (
            <div className="rule-row__line">
              {fits.name} may fit, from {because(t)}.
            </div>
          )}
        </div>
        <div className="sort-item__fields">
          {mine.length > 0 && groupField(t)}
          {t.needsStocks && stocksField(t)}
        </div>
      </div>
    );
  };

  const detail = only && detailOf(only);
  return (
    <Modal
      open={items !== null}
      onClose={() => !saving && onClose()}
      variant="form"
      labelledBy="sort-title"
    >
      <Modal.Header
        title={only ? "Sort holding" : "Sort holdings"}
        subtitle={
          only
            ? [label(only.code), detail].filter(Boolean).join(", ")
            : "Anything you leave blank stays on the list."
        }
        id="sort-title"
      />
      <Modal.Body gap={14}>
        {only ? one(only) : <div>{items?.map(row)}</div>}
        {error && (
          <div role="alert" style={{ color: "var(--loss)", fontSize: 12.5 }}>
            {error}
          </div>
        )}
      </Modal.Body>
      <Modal.Footer>
        <button type="button" className="btn ghost" onClick={onClose} disabled={saving}>
          Cancel
        </button>
        <button type="button" className="btn primary" onClick={submit} disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
      </Modal.Footer>
    </Modal>
  );
}
