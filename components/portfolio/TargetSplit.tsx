"use client";

// What drift is measured on: one list that adds up to the scope's total. What counts
// first, then every portfolio, holding and cash account left out of the target.

import { useState } from "react";
import { Icon } from "@/components/Icon";
import { PrivateAmount } from "@/components/PrivateAmount";
import { fmtTHBClean } from "@/lib/format";
import { foldLines, type TargetSplit as Split, type SplitLine } from "@/lib/portfolio/target-split";

function Line({
  name,
  kind,
  value,
  pct,
  total = false,
}: {
  name: React.ReactNode;
  kind?: string;
  /** Null leaves the figures out, for a line that only holds the toggle. */
  value: number | null;
  pct: number;
  total?: boolean;
}) {
  return (
    <div className={`target-split__line${total ? " target-split__line--total" : ""}`}>
      <span className="target-split__name">
        {name}
        {kind && <span className="target-split__kind"> · {kind}</span>}
      </span>
      {value != null && (
        <>
          <span className="num">
            <PrivateAmount>{fmtTHBClean(value)}</PrivateAmount>
          </span>
          <span className="num">{pct.toFixed(1)}%</span>
        </>
      )}
    </div>
  );
}

function Lines({ lines, kind }: { lines: SplitLine[]; kind: "no target" | "reserved cash" }) {
  const [open, setOpen] = useState(false);
  const { shown, rest } = foldLines(lines);
  return (
    <>
      {(open ? lines : shown).map((l) => (
        <Line key={l.key} name={l.name} kind={kind} value={l.value} pct={l.pct} />
      ))}
      {rest && (
        <Line
          name={
            <button
              type="button"
              className="link-btn"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open ? "Show fewer" : `${rest.count} more`}
              <Icon name={open ? "chevron-up" : "chevron-down"} size={11} />
            </button>
          }
          kind={open ? undefined : kind}
          value={open ? null : rest.value}
          pct={rest.pct}
        />
      )}
    </>
  );
}

export function TargetSplit({ split }: { split: Split }) {
  return (
    <div className="target-split">
      <Line name={split.counted.name} value={split.counted.value} pct={split.counted.pct} />
      <Lines lines={split.noTarget} kind="no target" />
      <Lines lines={split.reserved} kind="reserved cash" />
      <Line name="Total" value={split.total} pct={split.total > 0 ? 100 : 0} total />
    </div>
  );
}
