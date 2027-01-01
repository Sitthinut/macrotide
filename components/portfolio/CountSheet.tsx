"use client";

// "Counted as stocks": how much of a mixed fund, or of money marked "No target", a target made of
// rules counts as stocks. No-target money may be left out; anything else needs a share.

import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { FormRow } from "@/components/ui/FormRow";
import { ChoiceField } from "@/components/ui/SegmentedControl";
import { saveSorts } from "@/lib/fetchers/sort-target";
import type { Counted } from "@/lib/portfolio/rules-view";

export function CountSheet({
  modelId,
  what,
  onClose,
}: {
  modelId: string;
  /** What to ask about; null while closed. */
  what: Counted | null;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<"out" | "share">("share");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!what) return;
    setKind(what.marked && what.stocks == null ? "out" : "share");
    setValue(what.stocks == null ? "" : String(what.stocks));
    setError(null);
    setSaving(false);
  }, [what]);

  const submit = async () => {
    if (!what) return;
    const typed = value.replace(/[%\s]/g, "");
    const stocks = kind === "out" ? null : Number(typed);
    if (stocks !== null && (typed === "" || !(stocks >= 0 && stocks <= 100))) {
      setError("Give a share from 0 to 100%.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await saveSorts(modelId, [
        {
          count: {
            ...(what.portfolioId ? { portfolioId: what.portfolioId } : {}),
            ...(what.fund ? { fund: what.fund } : {}),
            stocks,
          },
        },
      ]);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save this. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const share = (
    <input
      id="count-share"
      className="sheet-input"
      inputMode="decimal"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      placeholder="e.g. 60"
      aria-label="Stocks, in percent"
    />
  );

  return (
    <Modal
      open={what !== null}
      onClose={() => !saving && onClose()}
      variant="form"
      labelledBy="count-title"
    >
      <Modal.Header
        title="Counted as stocks"
        subtitle={what ? `${what.name}, in the stocks share of this target` : undefined}
        id="count-title"
      />
      <Modal.Body gap={14}>
        {what?.marked ? (
          <FormRow label="In the stocks share">
            <ChoiceField
              label="In the stocks share"
              value={kind}
              onChange={setKind}
              disabled={saving}
              choices={[
                {
                  value: "out",
                  label: "Left out",
                  hint: "The stocks share is worked out without it.",
                },
                { value: "share", label: "Stocks %", control: share },
              ]}
            />
          </FormRow>
        ) : (
          <FormRow
            label="Stocks %"
            htmlFor="count-share"
            hint="How much of it is in stocks. A fund's fact sheet says; for gold it is 0%."
          >
            {share}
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
