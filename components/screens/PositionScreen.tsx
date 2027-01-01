"use client";

// PositionScreen — one fund's record: the app-native per-position summary
// (`.hero-block` value + unrealised, a per-fund `.stats-strip`, a value-vs-cost
// chart) sitting directly above the history that produced it (the ticker-scoped
// HistoryList). Reached by tapping a holding; back is a chevron.

import { useState } from "react";
import { DetailSheetHost } from "@/components/DetailSheetHost";
import { HistoryList, type OpenRow } from "@/components/history/HistoryList";
import { Icon } from "@/components/Icon";
import { NavChart } from "@/components/InteractiveCharts";
import { PrivateAmount } from "@/components/PrivateAmount";
import { FundPickLine } from "@/components/portfolio/FundChoice";
import type { RecordTarget } from "@/components/RecordSheet";
import { ClosedFundCallout } from "@/components/ui/ClosedFundCallout";
import { MiniTag } from "@/components/ui/MiniTag";
import { Stat } from "@/components/ui/Stat";
import {
  type SeriesRange,
  useEarmarks,
  useHoldingSeries,
  useHoldings,
} from "@/lib/fetchers/portfolio";
import { useResource } from "@/lib/fetchers/swr";
import { fmtRatioPct, fmtTHBClean, fmtTHBSigned } from "@/lib/format";
import { fundLookupId, tickerKey } from "@/lib/market/sources";
import { DetailStackProvider, useDetailStack } from "@/lib/nav/detail-stack";
import { NAV_CHART_HEIGHT } from "@/lib/portfolio/adapter";
import { holdingReviewNote } from "@/lib/portfolio/fund-closure";
import { sumPositions } from "@/lib/portfolio/lots";
import { symbolLabels } from "@/lib/portfolio/symbol-label";
import type { TransactionAnalytics } from "@/lib/portfolio/transaction-analytics";
import { usePrivacy } from "@/lib/stores/privacy";

type AnalyticsResponse = TransactionAnalytics & { transactionCount: number };

// Range pills for the value chart, mapping a short UI label to a SeriesRange.
const VALUE_RANGES: { lbl: string; range: SeriesRange }[] = [
  { lbl: "1M", range: "1mo" },
  { lbl: "3M", range: "3mo" },
  { lbl: "6M", range: "6mo" },
  { lbl: "1Y", range: "1y" },
  { lbl: "All", range: "max" },
];

// Hero rounds units/avg-cost for legibility; full precision lives on History rows.
const num = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

export interface PositionScreenProps {
  ticker: string;
  onBack: () => void;
  onRecord: () => void;
  /** Opens the Record flow pre-filled for this holding (a closed fund's payout or switch). */
  onRecordHolding?: (target: RecordTarget) => void;
}

// Wraps the position page in a DetailStackProvider so its detail overlays share
// one "modal as page" stack (host rendered inside).
export function PositionScreen(props: PositionScreenProps) {
  return (
    <DetailStackProvider>
      <PositionScreenInner {...props} />
    </DetailStackProvider>
  );
}

function PositionScreenInner({
  ticker: position,
  onBack,
  onRecord,
  onRecordHolding,
}: PositionScreenProps) {
  const { hidden: valuesHidden } = usePrivacy();
  const [range, setRange] = useState<SeriesRange>("6mo");
  const [openRow, setOpenRow] = useState<OpenRow | null>(null);
  // Detail overlays share one stack (modal-as-page): the US security sheet's
  // cross-links push a Thai fund on top, and one host renders the top with Back/✕.
  const detailStack = useDetailStack();
  const { data: holdings } = useHoldings();
  const labels = symbolLabels(holdings ?? []);
  const { data: a } = useResource<AnalyticsResponse>(
    `/api/transactions/analytics?ticker=${encodeURIComponent(position)}`,
  );
  const { data: vs } = useHoldingSeries(position, range);

  // `position` is the holding's code, or its position key when another fund took the
  // code (positionRef): match the key, so two funds under one code stay apart.
  const isPosition = (h: { ticker: string; positionKey?: string | null }) =>
    tickerKey(h.positionKey ?? h.ticker) === tickerKey(position) ||
    (!h.positionKey && h.ticker === position);
  const holding = (holdings ?? []).find(isPosition);
  const ticker = holding?.ticker ?? position;
  // A closed fund keeps its last NAV, and a class whose code a different fund took
  // may be valued at a stand-in price: say so, so the holder reviews it. Two funds
  // can share this code (one closed, one taken over), so word it for that too.
  const held = (holdings ?? []).filter(isPosition);
  const closedHolding = held.find((h) => h.fundClosure) ?? null;
  const closure = closedHolding?.fundClosure ?? null;
  const estimate =
    a?.estimatedPrices?.find((e) => tickerKey(e.ticker) === tickerKey(ticker))?.basis ?? null;
  const shared = closure != null && held.some((h) => !h.fundClosure);
  const unpriced = a != null && a.marketValue == null;
  // A closed fund gets the callout; a value that is only estimated keeps a tag + note.
  const estimateNote = closure ? null : holdingReviewNote({ estimate });
  const recordClosed =
    onRecordHolding && closedHolding
      ? () =>
          onRecordHolding({
            ticker: closedHolding.ticker,
            ledgerTicker: closedHolding.ledgerTicker,
            name: closedHolding.englishName,
            quoteSource: closedHolding.quoteSource,
            bucketId: closedHolding.bucketId,
          })
      : undefined;
  // Entries whose fund is still to be picked: one line above the entries, whose link
  // opens the first of them.
  const checks = held.flatMap((h) => (h.fundCheck ? [h.fundCheck] : []));
  const toPick = checks.reduce((n, c) => n + c.count, 0);
  // Cash accounts (#149) get a balance-focused view, not the fund metrics (avg
  // cost / NAV / unrealised / cost basis / realized all collapse to noise).
  const isCash = holding?.quoteSource === "cash";
  // The fund's name when it adds to the ticker, and whether the user took it out of the target.
  const subtitle = [
    holding?.englishName !== ticker && holding?.englishName,
    holding?.noTarget && "No target",
  ]
    .filter(Boolean)
    .join(" · ");
  // US stocks & ETFs open the rich US security sheet, not the Thai fund sheet
  // (which would 404 on a US symbol).
  const isMarket = holding?.quoteSource === "market";
  const { data: earmarks } = useEarmarks();
  const cashMark = (earmarks ?? []).find(
    (e) =>
      e.scope === "account" &&
      e.bucketId === holding?.bucketId &&
      tickerKey(e.ticker ?? "") === tickerKey(ticker),
  );
  const cashReserved = cashMark?.role === "reserved";
  // Two entries when two funds held under one code: the value covers both, so do these.
  const matches = a?.positions.filter((p) => tickerKey(p.ticker) === tickerKey(ticker)) ?? [];
  const pos = matches.length > 1 ? sumPositions(matches) : (matches[0] ?? a?.positions[0]);
  const value = a?.marketValue ?? null;
  const costBasis = pos?.costBasis ?? null;
  const units = pos?.units ?? holding?.units ?? 0;
  const avgCost = pos?.avgCost ?? null;
  const unrealised = value != null && costBasis != null ? value - costBasis : null;
  const unrealisedPct = unrealised != null && costBasis ? unrealised / costBasis : null;
  const navPerUnit = value != null && units > 0 ? value / units : null;
  const irr = a?.irr;

  // Value-over-time (units × NAV × fx) with the cost-basis line beneath it, so
  // the gap reads as unrealized gain. Mapped to NavChart's {d,v} shape.
  const valueData = (vs?.value ?? []).map((p) => ({ d: p.date, v: p.value }));
  const costData = (vs?.costBasis ?? []).map((p) => ({ d: p.date, v: p.value }));

  return (
    <div className="screen">
      <div className="topbar">
        <button
          className="icon-btn"
          onClick={onBack}
          aria-label="Back to portfolio"
          style={{ marginRight: 8 }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        {/* The ticker used to live here, but squeezed between the back arrow and
            the two buttons a long hyphenated code (ONE-ALLCHINA-ASSF) broke onto
            2–3 lines. It now headlines the hero block below at full width; keep a
            spacer so the buttons stay right-aligned. */}
        <div style={{ flex: 1 }} />
        {holding && holding.quoteSource !== "cash" && (
          <button
            className="btn ghost sm"
            onClick={() =>
              detailStack.push(
                isMarket
                  ? { kind: "us", symbol: ticker }
                  : { kind: "fund", id: fundLookupId(holding), code: ticker },
              )
            }
          >
            {isMarket ? "Security details" : "Fund details"}
          </button>
        )}
        <button
          className="btn ghost sm"
          onClick={onRecord}
          style={{ gap: 4, borderColor: "var(--accent)", color: "var(--accent)" }}
        >
          <Icon name="plus" size={12} /> Record
        </button>
      </div>

      <div style={{ padding: "4px 16px 40px", maxWidth: 760, margin: "0 auto" }}>
        {/* The screen content already has 16px side padding; the shared .hero-block
            adds its own 16px, double-indenting the hero past the 4px-margin boxes
            below. Drop the horizontal padding here so the 3 rows line up with them. */}
        <div className="hero-block" style={{ padding: "6px 4px 4px" }}>
          {closure && (
            <ClosedFundCallout
              closure={closure}
              estimate={estimate}
              shared={shared}
              unpriced={unpriced}
              onRecord={recordClosed}
            />
          )}
          {/* Ticker headlines the position at full width (it no longer fits in the
              topbar), with the fund's full name muted beneath it. */}
          {/* Same 3-line hero for cash + funds: mono headline, muted subtitle, value.
              Cash headlines its account name and shows its role in the subtitle slot. */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <div
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 15,
                fontWeight: 700,
                letterSpacing: "0.02em",
                color: "var(--ink)",
                lineHeight: 1.2,
              }}
            >
              {isCash ? holding?.englishName || ticker : labels.label(ticker)}
            </div>
            {estimateNote && (
              <MiniTag label="Estimated" color="var(--muted)" bg="var(--card-soft)" />
            )}
          </div>
          {isCash ? (
            <div style={{ fontSize: 13, color: "var(--ink-soft)", marginTop: 2, marginBottom: 4 }}>
              {cashReserved ? "Reserved Cash" : "Investable Cash"}
              {cashMark?.purpose ? ` · ${cashMark.purpose}` : ""}
            </div>
          ) : (
            subtitle && (
              <div
                style={{ fontSize: 13, color: "var(--ink-soft)", marginTop: 2, marginBottom: 4 }}
              >
                {subtitle}
              </div>
            )
          )}
          <div className="hero-value">
            {value != null ? (
              <PrivateAmount wide>
                ฿{Math.floor(value).toLocaleString("en-US")}
                <span className="cents">.{value.toFixed(2).split(".")[1] || "00"}</span>
              </PrivateAmount>
            ) : (
              "—"
            )}
          </div>
          <div className="hero-sub">
            {isCash ? null : unrealised != null ? (
              <span className={`delta-pill${unrealised < 0 ? " down" : ""}`}>
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                  <path
                    d={unrealised >= 0 ? "M6 2L10 7H2L6 2Z" : "M6 10L2 5H10L6 10Z"}
                    fill="currentColor"
                  />
                </svg>
                ฿{Math.abs(Math.round(unrealised)).toLocaleString("en-US")}
                {unrealisedPct != null ? ` · ${fmtRatioPct(unrealisedPct)}` : ""} unrealised
              </span>
            ) : value == null ? (
              <span className="muted">price unavailable</span>
            ) : null}
          </div>
          {estimateNote && (
            <p className="muted" style={{ fontSize: 11, lineHeight: 1.5, margin: "6px 0 0" }}>
              {estimateNote}
            </p>
          )}
        </div>

        {/* Composition — what you hold, near the value. A soft stats-strip (the
            app's boxed pattern for grouped small numbers), visually distinct from
            the bordered performance cards below. units × avg ≈ cost basis and
            units × NAV ≈ value, so the trio is self-checking. Rounded here; full
            precision lives on the History rows. */}
        {!isCash && (
          <>
            <div
              className="stats-strip"
              style={{ gridTemplateColumns: "1fr 1fr 1fr", margin: "12px 4px 6px" }}
            >
              <div>
                <div className="lbl">UNITS</div>
                <div className="val">{num(units)}</div>
              </div>
              <div>
                <div className="lbl">AVG COST</div>
                <div className="val">{avgCost != null ? `฿${num(avgCost)}` : "—"}</div>
              </div>
              <div>
                <div className="lbl">NAV</div>
                <div className="val">{navPerUnit != null ? `฿${num(navPerUnit)}` : "—"}</div>
              </div>
            </div>

            <div className="stat-cards-cq">
              <div className="stat-cards">
                <Stat
                  label="RETURN"
                  value={irr != null ? fmtRatioPct(irr) : "—"}
                  tone={irr == null ? "neutral" : irr >= 0 ? "up" : "down"}
                  caption={
                    irr != null
                      ? a?.noCostFunds.length
                        ? "money-weighted. Leaves out units with no cost."
                        : "money-weighted"
                      : (a?.irrUnavailable ?? "Return appears after about a month of activity.")
                  }
                />
                <Stat
                  label="INVESTED"
                  value={
                    pos && costBasis == null && !a?.costBasisTotal ? (
                      "—"
                    ) : (
                      <PrivateAmount>{fmtTHBClean(a?.costBasisTotal ?? 0)}</PrivateAmount>
                    )
                  }
                  caption="cost basis"
                />
                <Stat
                  label="REALIZED"
                  value={<PrivateAmount>{fmtTHBSigned(a?.realizedTotal ?? 0)}</PrivateAmount>}
                  tone={
                    (a?.realizedTotal ?? 0) > 0
                      ? "up"
                      : (a?.realizedTotal ?? 0) < 0
                        ? "down"
                        : "neutral"
                  }
                  caption="from sells"
                />
                <Stat
                  label="INCOME"
                  value={<PrivateAmount>{fmtTHBClean(a?.incomeTotal ?? 0)}</PrivateAmount>}
                  caption="dividends"
                />
              </div>
            </div>
          </>
        )}

        {valueData.length > 1 && (
          <div style={{ marginTop: 16 }}>
            <div className="section-header" style={{ padding: "0 4px", marginBottom: 6 }}>
              <h3 style={{ fontSize: 13 }}>{isCash ? "Balance over time" : "Value over time"}</h3>
              <div className="range-pills">
                {VALUE_RANGES.map((r) => (
                  <button
                    key={r.lbl}
                    type="button"
                    data-active={range === r.range}
                    onClick={() => setRange(r.range)}
                  >
                    {r.lbl}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ padding: "0 4px" }}>
              <NavChart
                data={valueData}
                investedData={isCash || !vs?.costKnown ? [] : costData}
                height={NAV_CHART_HEIGHT}
                seriesLabel={isCash ? "Balance" : "Value"}
                valuesHidden={valuesHidden}
              />
            </div>
            {vs?.estimatedThrough && (
              <p
                className="muted"
                style={{ fontSize: 11, lineHeight: 1.5, padding: "6px 4px 0", margin: 0 }}
              >
                Values up to {vs.estimatedThrough} are estimated from your recorded prices — exact
                fund prices weren’t available that far back.
              </p>
            )}
          </div>
        )}

        <div
          className="section-header"
          style={{ padding: "0 4px", marginTop: 18, marginBottom: 4 }}
        >
          <h3 style={{ fontSize: 13 }}>How you got here</h3>
        </div>
        {toPick > 0 && (
          <FundPickLine
            count={toPick}
            onPick={() => setOpenRow({ id: checks[0].firstRowId, nonce: Date.now() })}
          />
        )}
        <HistoryList ticker={position} showRecap={false} onAddEntry={onRecord} openRow={openRow} />
      </div>

      {/* One host: US security or Thai fund detail, plus the funds its cross-links
          push — one modal with Back/Close (modal-as-page). */}
      <DetailSheetHost
        heldFund={recordClosed ? { code: ticker, onRecord: recordClosed } : undefined}
      />
    </div>
  );
}
