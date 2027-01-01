"use client";

// A target made of rules, as it stands: one headline, then each rule with where it is now and
// its limits, the holdings that need sorting, and how no-target money and mixed funds count.
// What the user says here is saved in the target itself, one holding at a time.

import { useState } from "react";
import { Icon } from "@/components/Icon";
import { PrivateAmount, PrivateText } from "@/components/PrivateAmount";
import { CountSheet } from "@/components/portfolio/CountSheet";
import { saveSort } from "@/lib/fetchers/sort-target";
import { fmtTHBClean } from "@/lib/format";
import type { GroupResult, RuleResult, RulesResult, ToSort } from "@/lib/portfolio/evaluate-rules";
import { limitsShort, nowText, openText, rulesTitle, toSortText } from "@/lib/portfolio/rules-text";
import {
  type Counted,
  countedLines,
  type RuleLine,
  ruleSections,
} from "@/lib/portfolio/rules-view";
import type { Holding, ModelPortfolio } from "@/lib/static/types";

/** Where a share is inside its allowed range. The text beside it says the same in words. */
function Bar({ r, scale }: { r: RuleResult | GroupResult; scale: number }) {
  const at = (v: number) => `${Math.min(100, Math.max(0, (v / scale) * 100))}%`;
  const low = Math.max(0, r.low);
  const high = Math.min(scale, r.high);
  const from = r.min ?? 0;
  const to = r.max ?? scale;
  return (
    <span className="rule-bar" aria-hidden="true">
      <span
        className="rule-bar__range"
        style={{ left: at(from), width: `calc(${at(to)} - ${at(from)})` }}
      />
      {r.now != null ? (
        <span className="rule-bar__now" style={{ left: at(r.now) }} />
      ) : high - low < scale ? (
        <span
          className="rule-bar__span"
          style={{ left: at(low), width: `calc(${at(high)} - ${at(low)})` }}
        />
      ) : null}
    </span>
  );
}

/**
 * What a full bar stands for: everything, or enough to see a small limit or a reserve. Rules
 * with only a most put it halfway, so under and over read the same in each of them.
 */
function scaleOf(r: RuleResult): number {
  if (r.min == null && r.max) return r.max * 2;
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

/** What a row adds when opened: its exact target, and the holdings it is about. */
function detailOf(line: RuleLine, result: RulesResult, label: (code: string) => string) {
  const { r } = line;
  const named =
    "kind" in r && r.kind === "holding"
      ? (r.over.length > 0 ? r.over : r.largest ? [r.largest] : [])
          .map((h) => label(h.code))
          .join(", ")
      : line.groupIds && heldIn(result, line.groupIds, label);
  return [line.target, named].filter((x): x is string => !!x);
}

function Row({ line, detail }: { line: RuleLine; detail: string[] }) {
  // A rule past its limits says which holdings are behind it without a tap.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? line.off;
  const { r } = line;
  const isRule = "kind" in r;
  const now = nowText(r);
  const waiting = isRule ? openText(r) : null;
  const face = (
    <>
      <span className="rule-line__what">
        <span className="rule-row__name">
          {line.off && <span className="status-dot" role="img" aria-label="Past its limits" />}
          {line.name}
        </span>
        <span className="rule-row__line">
          <PrivateText>{limitsShort(r)}</PrivateText>
          {detail.length > 0 && <Icon name="chevron-right" size={12} />}
        </span>
      </span>
      <Bar r={r} scale={isRule ? scaleOf(r) : 100} />
      <span className="num rule-row__now">
        {isRule && r.kind === "reserve" ? <PrivateAmount>{now}</PrivateAmount> : now}
      </span>
    </>
  );
  return (
    <div className="rule-item">
      {detail.length > 0 ? (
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
      {open && detail.length > 0 && (
        <div className="rule-row__line rule-line__more">
          {detail.map((d) => (
            <div key={d}>{d}</div>
          ))}
        </div>
      )}
    </div>
  );
}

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
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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

  const place = async (t: ToSort, groupId: string | null) => {
    setSaving(t.code);
    setError(null);
    try {
      await saveSort(model.id, { place: { fund: t.ref, groupId } });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save this. Try again.");
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="card">
      <div className="rule-status">
        <PrivateText>{rulesTitle(result, label)}</PrivateText>
      </div>
      <div className="rule-list">
        <div className="rule-sections">
          {ruleSections(rules, result).map((s) => {
            const waiting = s.split && openText(s.split);
            return (
              <div key={s.key} className="rule-section">
                {s.heading && <div className="rule-head">{s.heading}</div>}
                {waiting && <div className="rule-row__line">{waiting}</div>}
                {s.lines.map((l) => (
                  <Row key={l.key} line={l} detail={detailOf(l, result, label)} />
                ))}
              </div>
            );
          })}
        </div>
      </div>

      {result.toSort.length > 0 && (
        <>
          <div className="rule-head">Needs sorting</div>
          {result.toSort.map((t) => {
            const first = t.suggestion?.groupId;
            const offered = t.candidates
              ? groups.filter((g) => t.candidates?.includes(g.id))
              : [...groups].sort((a, b) => Number(b.id === first) - Number(a.id === first));
            return (
              <div key={`${t.ref.bucketId ?? ""}:${t.code}`} className="rule-row">
                <div className="row between" style={{ gap: 10, alignItems: "baseline" }}>
                  <span className="rule-row__name">{label(t.code)}</span>
                  <span className="num rule-row__now">
                    <PrivateAmount>{fmtTHBClean(t.value)}</PrivateAmount>
                  </span>
                </div>
                <div className="rule-row__line">
                  {t.ref.bucketId
                    ? `Cash in ${portfolioName(t.ref.bucketId)}, ${toSortText(t)}`
                    : t.name !== t.code
                      ? `${t.name}, ${toSortText(t)}`
                      : `It ${toSortText(t)}`}
                </div>
                <div className="rule-choices">
                  {t.needsGroup &&
                    offered.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        className="chip"
                        data-active={g.id === first || undefined}
                        disabled={saving !== null}
                        onClick={() => place(t, g.id)}
                      >
                        {g.name}
                        {g.id === first && <span className="sr-only"> (suggested)</span>}
                      </button>
                    ))}
                  {t.needsGroup && groups.length > 0 && (
                    <button
                      type="button"
                      className="chip"
                      disabled={saving !== null}
                      onClick={() => place(t, null)}
                    >
                      Not in a group
                    </button>
                  )}
                  {t.needsStocks && (
                    <button
                      type="button"
                      className="chip"
                      onClick={() =>
                        setCounting({
                          name: label(t.code),
                          fund: t.ref,
                          stocks: null,
                          marked: false,
                        })
                      }
                    >
                      Set stocks %
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </>
      )}

      {counted.length > 0 && (
        <>
          <div className="rule-head">How it counts</div>
          {counted.map((c) => (
            <div key={c.key} className="rule-row row between" style={{ gap: 10 }}>
              <span className="rule-row__name">
                {c.name}
                {c.marked && <span className="rule-row__kind"> · No target</span>}
              </span>
              <button
                type="button"
                className="link-btn"
                aria-label={`${c.name}: change how it counts`}
                onClick={() => setCounting(c)}
              >
                {c.stocks == null ? "Left out" : `${pct(c.stocks)} stocks`}
                <Icon name="chevron-right" size={12} />
              </button>
            </div>
          ))}
        </>
      )}

      {error && (
        <div role="alert" className="rule-row__line" style={{ color: "var(--loss)" }}>
          {error}
        </div>
      )}
      <CountSheet modelId={model.id} what={counting} onClose={() => setCounting(null)} />
    </div>
  );
}
