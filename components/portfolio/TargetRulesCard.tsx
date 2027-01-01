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
import {
  limitsText,
  nowText,
  openText,
  ruleName,
  rulesHeadline,
  toSortText,
} from "@/lib/portfolio/rules-text";
import { type Counted, countedLines } from "@/lib/portfolio/rules-view";
import type { Holding, ModelPortfolio } from "@/lib/static/types";

/** Where a share is inside its allowed range. The text beside it says the same in words. */
function Bar({ r, scale }: { r: RuleResult | GroupResult; scale: number }) {
  const at = (v: number) => `${Math.min(100, Math.max(0, (v / scale) * 100))}%`;
  const low = Math.max(0, r.low);
  const high = Math.min(scale, r.high);
  const from = r.min ?? 0;
  const to = r.max ?? scale;
  return (
    <div className="rule-bar" aria-hidden="true">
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
    </div>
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

function Row({
  name,
  r,
  line,
  open,
  detail,
  off,
  scale = 100,
}: {
  name: string;
  r: RuleResult | GroupResult;
  line: string;
  /** Why the figure is a range. */
  open?: string | null;
  detail?: string | null;
  off: boolean;
  scale?: number;
}) {
  const now = nowText(r);
  return (
    <div className="rule-row">
      <div className="row between" style={{ gap: 10, alignItems: "baseline" }}>
        <span className="rule-row__name">
          {off && <span className="status-dot" role="img" aria-label="Past its limits" />}
          {name}
        </span>
        <span className="num rule-row__now">
          {"kind" in r && r.kind === "reserve" ? <PrivateAmount>{now}</PrivateAmount> : now}
        </span>
      </div>
      <div className="rule-row__line">
        <PrivateText>{line}</PrivateText>
      </div>
      <Bar r={r} scale={scale} />
      {open && <div className="rule-row__line">{open}</div>}
      {detail && <div className="rule-row__line">{detail}</div>}
    </div>
  );
}

const pct = (n: number) => `${Number(n.toFixed(4))}%`;

/** The holdings in a group, largest first, so what was counted there can be seen. */
function heldIn(result: RulesResult, groupId: string, label: (code: string) => string) {
  const held = result.assigned
    .filter((a) => a.groupId === groupId)
    .sort((a, b) => b.value - a.value)
    .map((a) => label(a.code));
  if (held.length === 0) return null;
  return held.length > 4
    ? `${held.slice(0, 3).join(", ")} and ${held.length - 3} more`
    : held.join(", ");
}

function RuleRows({
  r,
  result,
  label,
}: {
  r: RuleResult;
  result: RulesResult;
  label: (code: string) => string;
}) {
  const open = openText(r);
  if (r.kind === "split") {
    return (
      <>
        <div className="rule-head">
          {ruleName(r)}
          {open && <div className="rule-row__line">{open}</div>}
        </div>
        {r.groups.map((g) => (
          <Row
            key={g.id}
            name={g.name}
            r={g}
            line={`Target ${pct(g.target)}, from ${pct(g.min)} to ${pct(g.max)}`}
            detail={heldIn(result, g.id, label)}
            off={g.low > g.max + 1e-9 || g.high < g.min - 1e-9}
          />
        ))}
      </>
    );
  }
  const named =
    r.kind === "holding"
      ? r.over.length > 1
        ? `Over it: ${r.over.map((h) => label(h.code)).join(", ")}`
        : (r.over[0] ?? r.largest) && label((r.over[0] ?? r.largest)?.code ?? "")
      : null;
  return (
    <Row
      name={ruleName(r)}
      r={r}
      line={limitsText(r)}
      open={open}
      detail={named}
      off={r.state === "outside"}
      scale={scaleOf(r)}
    />
  );
}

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

  // With several past their limits the headline only counts them, so they come first.
  const off = result.rules.filter((r) => r.state === "outside");
  const ordered =
    off.length > 1 ? [...off, ...result.rules.filter((r) => !off.includes(r))] : result.rules;

  return (
    <div className="card">
      <div className="rule-title">{rulesHeadline(result)}</div>
      {ordered.map((r) => (
        <RuleRows key={r.id} r={r} result={result} label={label} />
      ))}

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
