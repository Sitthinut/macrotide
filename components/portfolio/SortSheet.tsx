"use client";

// Sorting one holding in a target made of rules: which group it is in and, for a mixed fund,
// how much of it is stocks. Nothing changes until it is saved.

import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { FormRow } from "@/components/ui/FormRow";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { saveSort } from "@/lib/fetchers/sort-target";
import type { ToSort } from "@/lib/portfolio/evaluate-rules";

/** A group's id never has a space, so this can't be one. */
const NONE = "no group";

export function SortSheet({
  modelId,
  what,
  name,
  detail,
  groups,
  onClose,
}: {
  modelId: string;
  /** The holding to ask about; null while closed. */
  what: ToSort | null;
  name: string;
  detail?: string;
  /** The groups it can go in. */
  groups: readonly { id: string; name: string }[];
  onClose: () => void;
}) {
  const [group, setGroup] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!what) return;
    setGroup(what.suggestion?.groupId ?? null);
    setValue("");
    setError(null);
    setSaving(false);
  }, [what]);

  const asksGroup = !!what?.needsGroup && groups.length > 0;
  const suggested = what?.suggestion?.groupId;

  const submit = async () => {
    if (!what) return;
    const typed = value.replace(/[%\s]/g, "");
    const stocks = Number(typed);
    if (asksGroup && group === null) return setError("Choose a group.");
    if (typed !== "" && !(stocks >= 0 && stocks <= 100))
      return setError("Give a share from 0 to 100%.");
    if (!asksGroup && typed === "") return setError("Say how much of it is stocks.");
    setSaving(true);
    setError(null);
    try {
      await saveSort(modelId, {
        ...(asksGroup ? { place: { fund: what.ref, groupId: group === NONE ? null : group } } : {}),
        ...(what.needsStocks && typed !== "" ? { count: { fund: what.ref, stocks } } : {}),
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save this. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={what !== null}
      onClose={() => !saving && onClose()}
      variant="form"
      labelledBy="sort-title"
    >
      <Modal.Header title={`Sort ${name}`} subtitle={detail} id="sort-title" />
      <Modal.Body gap={14}>
        {asksGroup && (
          <FormRow label="Which group is it in?">
            <SegmentedControl
              className="pick-list"
              label="Which group is it in?"
              options={[
                ...[...groups]
                  .sort((a, b) => Number(b.id === suggested) - Number(a.id === suggested))
                  .map((g) => ({
                    value: g.id,
                    label: g.name,
                    note: g.id === suggested ? "Suggested" : undefined,
                  })),
                { value: NONE, label: "Not in a group" },
              ]}
              selected={group}
              onSelect={setGroup}
              disabled={saving}
            />
          </FormRow>
        )}
        {what?.needsStocks && (
          <FormRow
            label="How much of it is stocks?"
            htmlFor="sort-stocks"
            hint={`In %. The fund's fact sheet says; for gold it is 0%.${asksGroup ? " You can leave it empty and add it later." : ""}`}
          >
            <input
              id="sort-stocks"
              className="sheet-input"
              inputMode="decimal"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="e.g. 60"
            />
          </FormRow>
        )}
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
