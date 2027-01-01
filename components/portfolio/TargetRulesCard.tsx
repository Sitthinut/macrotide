"use client";

// A target made of rules, as it stands: one headline, then each rule with where it is now and
// its limits, the holdings that need sorting, and how no-target money and mixed funds count.
// What the user says here is saved in the target itself.

import { type ReactNode, useState } from "react";
import { Icon } from "@/components/Icon";
import { PrivateAmount, PrivateText } from "@/components/PrivateAmount";
import { CountSheet } from "@/components/portfolio/CountSheet";
import { SortSheet } from "@/components/portfolio/SortSheet";
import type { GroupResult, RuleResult, RulesResult, ToSort } from "@/lib/portfolio/evaluate-rules";
import { limitsShort, missingText, nowText, rulesTitle } from "@/lib/portfolio/rules-text";
import {
  type Counted,
  countedLines,
  type RuleLine,
  ruleSections,
} from "@/lib/portfolio/rules-view";
import type { Holding, ModelPortfolio } from "@/lib/static/types";

/**
 * Where a share is inside its allowed range; the text beside it says the same in words. No
 * mark while it isn't certain: a second stretch beside the allowed one reads as another limit.
 */
function Bar({ r, scale }: { r: RuleResult | GroupResult; scale: number }) {
  const at = (v: number) => `${Math.min(100, Math.max(0, (v / scale) * 100))}%`;
  const from = r.min ?? 0;
  const to = r.max ?? scale;
  return (
    <span className="rule-bar" aria-hidden="true">
      <span
        className="rule-bar__range"
        style={{ left: at(from), width: `calc(${at(to)} - ${at(from)})` }}
      />
      {r.now != null && <span className="rule-bar__now" style={{ left: at(r.now) }} />}
    </span>
  );
}

/**
 * What a full bar stands for: everything, or enough to see a small limit or a reserve. Rules
 * with only a most put it halfway, so under and over read the same in each of them.
 */
function scaleOf(r: RuleResult): number {
  // A small limit gets room to show a share past it, but no share goes past 100%.
  if (r.min == null && r.max) return Math.min(100, r.max * 2);
  if (r.kind === "reserve") return Math.max((r.min ?? 0) * 1.5, r.low * 1.1);
  return 100;
}

/** The holdings in some groups, largest first, so what was counted there can be seen. */
function heldIn(result: RulesResult, groupIds: string[], label: (code: string) => string) {
  const held = result.assigned
    .filter((a) => groupIds.includes(a.groupId))
    .sort((a, b) => b.value - a.value)
    .map((a) => label(a.code));
  if (held.length === 0) return null;
  return held.length > 4
    ? `${held.slice(0, 3).join(", ")} and ${held.length - 3} more`
    : held.join(", ");
}

/** What a row adds when opened, as a label and a value: its exact target, and its holdings. */
function detailOf(line: RuleLine, result: RulesResult, label: (code: string) => string) {
  const { r } = line;
  const list: [string, string][] = [];
  if (line.target) list.push(["Target", line.target]);
  if ("kind" in r && r.kind === "holding") {
    const over = r.over.length > 0;
    const named = (over ? r.over : r.largest ? [r.largest] : []).map((h) => label(h.code));
    if (named.length > 0) list.push([over ? "Over the limit" : "Holding", named.join(", ")]);
  } else {
    const held = line.groupIds && heldIn(result, line.groupIds, label);
    if (held) list.push(["Holds", held]);
  }
  return list;
}

function Row({
  line,
  detail,
  estimates = [],
  onEstimate,
}: {
  line: RuleLine;
  detail: [string, string][];
  /** What the user said counts as stocks, on the row for the overall mix. */
  estimates?: readonly (Counted & { key: string })[];
  onEstimate: (c: Counted) => void;
}) {
  // A rule past its limits says which holdings are behind it without a tap.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? line.off;
  const { r } = line;
  const isRule = "kind" in r;
  const opens = detail.length > 0 || estimates.length > 0;
  const now = nowText(r);
  const waiting = isRule ? missingText(r) : null;
  const face = (
    <>
      <span className="rule-line__what">
        <span className="rule-row__name">
          {line.off && <span className="status-dot" role="img" aria-label="Past its limits" />}
          {line.name}
        </span>
        <span className="rule-row__line">
          <PrivateText>{limitsShort(r)}</PrivateText>
          {opens && <Icon name="chevron-right" size={12} />}
        </span>
      </span>
      <Bar r={r} scale={isRule ? scaleOf(r) : 100} />
      <span className="num rule-row__now" data-open={r.now == null || undefined}>
        {isRule && r.kind === "reserve" ? <PrivateAmount>{now}</PrivateAmount> : now}
      </span>
    </>
  );
  return (
    <div className="rule-item">
      {opens ? (
        <button
          type="button"
          className="rule-line"
          aria-expanded={open}
          onClick={() => setToggled(!open)}
        >
          {face}
        </button>
      ) : (
        <div className="rule-line">{face}</div>
      )}
      {waiting && <div className="rule-row__line rule-line__more">{waiting}</div>}
      {open && opens && (
        <dl className="rule-facts rule-line__more">
          {detail.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
          {estimates.length > 0 && (
            <div>
              <dt>Your estimates</dt>
              <dd>
                {estimates.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    className="rule-estimate"
                    onClick={() => onEstimate(c)}
                  >
                    {c.name}
                    <span>
                      {c.stocks == null ? "Left out" : `${pct(c.stocks)} stocks`}
                      <Icon name="chevron-right" size={12} />
                    </span>
                  </button>
                ))}
              </dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}

/** Holdings named in the row to sort, before "and N more". */
const SORT_NAMES = 3;

const pct = (n: number) => `${Number(n.toFixed(4))}%`;

export function TargetRulesCard({
  model,
  result,
  holdings,
  label,
  portfolioName,
}: {
  model: ModelPortfolio;
  result: RulesResult;
  holdings: readonly Holding[];
  label: (code: string) => string;
  portfolioName: (id: string) => string;
}) {
  const [sorting, setSorting] = useState<readonly ToSort[] | null>(null);
  const [counting, setCounting] = useState<Counted | null>(null);
  const rules = model.rules;
  if (!rules) return null;
  const counted = countedLines(rules, holdings, { label, portfolioName });
  // The part's name only where the group's alone wouldn't say which one it is.
  const all = rules.parts.flatMap((p) => p.groups.map((g) => ({ p, g })));
  const groups = all.map(({ p, g }) => ({
    id: g.id,
    name:
      p.groups.length === 1
        ? p.name
        : all.some((x) => x.g !== g && x.g.name.toLowerCase() === g.name.toLowerCase())
          ? `${p.name}: ${g.name}`
          : g.name,
  }));

  const title = rulesTitle(result, label);
  // The summary says so only when a rule waits on it; then it comes first, and needs no heading.
  const first = title.includes("to sort");
  const named = (t: ToSort) =>
    t.ref.bucketId
      ? `Cash in ${portfolioName(t.ref.bucketId)}`
      : t.name !== t.code
        ? t.name
        : undefined;
  const waiting = result.toSort;
  const shown = waiting.slice(0, SORT_NAMES).map((t) => label(t.code));
  const ranges = result.rules.some((r) => r.waits && (r.waits.group > 0 || r.waits.stocks > 0));
  // One row however many there are; the window lists them.
  const toSort = (heading: ReactNode) => (
    <div className="row between" style={{ gap: 12 }}>
      <div style={{ minWidth: 0 }}>
        {heading}
        <div className="rule-row__line">
          {waiting.length > SORT_NAMES
            ? `${shown.join(", ")}, and ${waiting.length - SORT_NAMES} more`
            : shown.join(", ")}
          {ranges && ". Some figures are ranges until then."}
        </div>
      </div>
      <button
        type="button"
        className="btn ghost sm"
        aria-label={waiting.length === 1 ? `Sort ${shown[0]}` : `Sort ${waiting.length} holdings`}
        onClick={() => setSorting(waiting)}
      >
        Sort
      </button>
    </div>
  );
  const status = (
    <div className="rule-status">
      <PrivateText>{title}</PrivateText>
    </div>
  );

  return (
    <div className="card">
      {first ? <div className="rule-sort">{toSort(status)}</div> : status}
      <div className="rule-list">
        <div className="rule-sections">
          {ruleSections(rules, result).map((s) => {
            const open = s.split && missingText(s.split);
            return (
              <div key={s.key} className="rule-section">
                <div className="rule-head">{s.heading}</div>
                {open && <div className="rule-row__line">{open}</div>}
                {s.lines.map((l) => (
                  <Row
                    key={l.key}
                    line={l}
                    detail={detailOf(l, result, label)}
                    estimates={"kind" in l.r && l.r.kind === "mix" ? counted : undefined}
                    onEstimate={setCounting}
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>

      {!first && waiting.length > 0 && toSort(<div className="rule-head">Needs sorting</div>)}

      <SortSheet
        modelId={model.id}
        items={sorting}
        label={label}
        detailOf={named}
        groups={groups}
        onClose={() => setSorting(null)}
      />
      <CountSheet modelId={model.id} what={counting} onClose={() => setCounting(null)} />
    </div>
  );
}
