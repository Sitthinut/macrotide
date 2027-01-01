"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ModelDonut } from "@/components/charts";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { RulesGlance, RulesOutline } from "@/components/portfolio/RulesOutline";
import { RulesSheet } from "@/components/RulesSheet";
import { TemplateSheet } from "@/components/TemplateSheet";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { useModelPortfoliosView } from "@/lib/fetchers/legacy";
import { invalidate } from "@/lib/fetchers/swr";
import { writeFetch } from "@/lib/fetchers/write";
import { modelPortfolioToInsert } from "@/lib/portfolio/adapter";
import { UNREADABLE_TARGET } from "@/lib/portfolio/target-rules";
import type { ModelPortfolio } from "@/lib/static/types";
import { onActivate } from "@/lib/ui-events";

/** A template's blended fee, or a dash when an estimated template knows no sleeve's fee. */
const terText = (m: ModelPortfolio) =>
  m.estimate && m.estimate.terCoverage === 0 ? "—" : `${m.ter.toFixed(2)}%`;

export interface ModelPortfoliosScreenProps {
  selectedId: string;
  /** The template to open on, from a link that names it; null opens the list. */
  initialId?: string | null;
  onSelect: (id: string) => void;
  onBack: () => void;
}

export function ModelPortfoliosScreen({
  selectedId,
  initialId = null,
  onSelect,
  onBack,
}: ModelPortfoliosScreenProps) {
  const { models, isLoading, error } = useModelPortfoliosView();
  const [openId, setOpenId] = useState<string | null>(initialId);
  const [buildOpen, setBuildOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "curated" | "custom">("all");

  const list = models ?? [];
  const open = list.find((m) => m.id === openId);

  const startNew = (open: (v: boolean) => void) => () => {
    setAddOpen(false);
    open(true);
  };
  const addCards = (
    <>
      <AddCard
        title="Add custom template"
        line="Pick funds or stocks and set each one's weight"
        onOpen={startNew(setBuildOpen)}
      />
      <AddCard
        title="Set shares and limits"
        line="Such as 80% stocks, never under 70%, met by any fitting fund"
        onOpen={startNew(setRulesOpen)}
      />
    </>
  );

  const chosen =
    filter === "custom"
      ? list.filter((m) => m.isCustom)
      : filter === "curated"
        ? list.filter((m) => !m.isCustom)
        : list;
  // The target in use leads, so it isn't below every built-in one.
  const filtered = [
    ...chosen.filter((m) => m.id === selectedId),
    ...chosen.filter((m) => m.id !== selectedId),
  ];

  // Duplicate-to-customize: fork a (built-in or any) model into a user-owned,
  // editable copy. The POST path stamps the current user via ownerId(), so the
  // copy is `built_in = false` and fully editable, while the shared original is
  // never mutated. Opens the new copy so the user can immediately edit it; if
  // the copy isn't saved, stays put and says why.
  const duplicateModel = async (m: ModelPortfolio) => {
    setDuplicateError(null);
    try {
      const copy: ModelPortfolio = {
        ...m,
        id: `custom_${Date.now()}`,
        name: `${m.name} (copy)`,
        isCustom: true,
      };
      const res = await writeFetch("/api/models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...modelPortfolioToInsert(copy), copyOf: m.id }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || typeof body?.id !== "string") {
        // A validation failure names the field that failed (e.g. a mix not adding up).
        const issue = body?.issues?.[0]?.message;
        setDuplicateError(
          typeof issue === "string"
            ? `Couldn't duplicate this template. ${issue}`
            : "Couldn't duplicate this template. Try again.",
        );
        return;
      }
      await invalidate("/api/models");
      setOpenId(body.id);
    } catch (err) {
      console.error("Failed to duplicate model:", err);
      setDuplicateError("Couldn't duplicate this template. Check your connection and try again.");
    }
  };

  const deleteModel = async (id: string) => {
    try {
      await fetch(`/api/models/${id}`, { method: "DELETE" });
      await invalidate("/api/models");
      setOpenId(null);
    } catch (err) {
      console.error("Failed to delete model:", err);
    }
  };

  if (open) {
    return (
      <ModelDetail
        key={open.id}
        model={open}
        selected={selectedId === open.id}
        onBack={() => {
          setDuplicateError(null);
          // Opened by a link to it, so Back returns to where the link was.
          if (open.id === initialId) onBack();
          else setOpenId(null);
        }}
        onSelect={onSelect}
        onDuplicate={() => duplicateModel(open)}
        duplicateError={duplicateError}
        onDelete={() => deleteModel(open.id)}
      />
    );
  }

  // Check error FIRST: the view's isLoading is `!data`, so a failed fetch
  // would otherwise show the skeleton forever instead of saying anything.
  if (error && !models) {
    return (
      <div className="screen">
        <div className="topbar">
          <div className="brand" style={{ flex: 1 }}>
            <span>Templates</span>
          </div>
        </div>
        <div style={{ padding: "0 14px" }}>
          <div className="card" style={{ fontSize: 12.5, color: "var(--loss)", padding: 14 }}>
            Failed to load templates. Check your connection and reload.
          </div>
        </div>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="screen">
        <div className="topbar">
          <div className="brand" style={{ flex: 1 }}>
            <span>Templates</span>
          </div>
        </div>
        <SkeletonRows rows={3} height={88} padding="14px 16px" />
      </div>
    );
  }

  return (
    <div className="screen">
      <div className="topbar">
        <button className="icon-btn" onClick={onBack} aria-label="Back" style={{ marginRight: 8 }}>
          <svg
            width="13"
            height="13"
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
        <div className="brand" style={{ flex: 1 }}>
          <span>Templates</span>
        </div>
        <button
          className="icon-btn"
          aria-label="Add custom"
          onClick={() => setAddOpen(true)}
          style={{ borderColor: "var(--accent)" }}
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--accent)"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>

      <div style={{ padding: "4px 20px 14px" }}>
        <p
          style={{
            fontSize: 13.5,
            color: "var(--ink-soft)",
            lineHeight: 1.5,
            margin: 0,
          }}
        >
          Time-tested index-investing strategies. Pick one as your{" "}
          <strong style={{ fontWeight: 500 }}>target allocation</strong>, duplicate one to make it
          yours, or build your own.
        </p>
      </div>

      <div className="filter-chips" style={{ padding: "0 16px 12px" }}>
        <button
          type="button"
          className="chip"
          data-active={filter === "all"}
          onClick={() => setFilter("all")}
        >
          All · {list.length}
        </button>
        <button
          type="button"
          className="chip"
          data-active={filter === "curated"}
          onClick={() => setFilter("curated")}
        >
          Curated · {list.filter((m) => !m.isCustom).length}
        </button>
        <button
          type="button"
          className="chip"
          data-active={filter === "custom"}
          onClick={() => setFilter("custom")}
        >
          Yours · {list.filter((m) => m.isCustom).length}
        </button>
      </div>

      <div
        style={{
          padding: "0 14px 14px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {filtered.map((m) => (
          <div
            key={m.id}
            className="card"
            style={{
              cursor: "pointer",
              borderColor: selectedId === m.id ? "var(--accent)" : "var(--line-soft)",
              borderWidth: selectedId === m.id ? 2 : 1,
              padding: 14,
            }}
            {...onActivate(() => setOpenId(m.id))}
          >
            <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
              {!m.rules && !m.unreadable && <ModelDonut mix={m.mix} size={56} />}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 14.5,
                    fontWeight: 500,
                    letterSpacing: "-0.01em",
                    lineHeight: 1.25,
                    marginBottom: 4,
                  }}
                >
                  {m.name}
                </div>
                <div
                  style={{
                    display: "flex",
                    gap: 6,
                    marginBottom: 6,
                    flexWrap: "wrap",
                  }}
                >
                  {selectedId === m.id && (
                    <span className="tag green" style={{ fontSize: 9 }}>
                      ● TARGET
                    </span>
                  )}
                  {m.isCustom && (
                    <span
                      className="tag"
                      style={{
                        fontSize: 9,
                        background: "var(--card-soft)",
                      }}
                    >
                      CUSTOM
                    </span>
                  )}
                </div>
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--muted)",
                    lineHeight: 1.35,
                    marginBottom: 8,
                  }}
                >
                  {m.tagline}
                </div>
                {m.rules ? (
                  <RulesGlance rules={m.rules} />
                ) : m.unreadable ? (
                  <div className="rule-summary">{UNREADABLE_TARGET}</div>
                ) : (
                  <div
                    style={{
                      display: "flex",
                      gap: 12,
                      fontSize: 11,
                      color: "var(--ink-soft)",
                      flexWrap: "wrap",
                    }}
                  >
                    <span className="num">
                      <span style={{ color: "var(--muted)" }}>Return</span>{" "}
                      {m.expectedReturn.toFixed(1)}%
                    </span>
                    <span className="num">
                      <span style={{ color: "var(--muted)" }}>Vol</span> {m.expectedVol.toFixed(1)}%
                    </span>
                    <span className="num">
                      <span style={{ color: "var(--muted)" }}>TER</span> {terText(m)}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>
        ))}

        {addCards}
      </div>

      <div className="section">
        <div
          style={{
            fontSize: 11,
            color: "var(--muted)",
            lineHeight: 1.5,
            padding: "0 4px",
            fontFamily: "var(--font-mono)",
          }}
        >
          ⓘ Expected return/vol are historical estimates, not guarantees. Past performance does not
          predict future results.
        </div>
      </div>

      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        variant="form"
        labelledBy="add-template-title"
      >
        <Modal.Header title="New template" id="add-template-title" showClose />
        <Modal.Body gap={10}>{addCards}</Modal.Body>
      </Modal>
      <RulesSheet
        open={rulesOpen}
        model={null}
        onClose={() => setRulesOpen(false)}
        onSaved={async (id) => {
          await invalidate("/api/models");
          setOpenId(id);
        }}
      />
      <TemplateSheet
        open={buildOpen}
        model={null}
        onClose={() => setBuildOpen(false)}
        onSaved={async (id) => {
          await invalidate("/api/models");
          setOpenId(id);
        }}
      />
    </div>
  );
}

/** The dashed card that starts a new template of one kind. */
function AddCard({ title, line, onOpen }: { title: string; line: string; onOpen: () => void }) {
  return (
    <div
      className="card"
      style={{
        padding: 14,
        cursor: "pointer",
        borderStyle: "dashed",
        borderColor: "var(--line)",
        background: "transparent",
        display: "flex",
        alignItems: "center",
        gap: 12,
      }}
      {...onActivate(onOpen)}
    >
      <div
        style={{
          width: 44,
          height: 44,
          borderRadius: 11,
          background: "var(--card-soft)",
          display: "grid",
          placeItems: "center",
          color: "var(--accent)",
        }}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
      </div>
      <div style={{ flex: 1 }}>
        <div
          style={{
            fontSize: 14,
            fontWeight: 500,
            letterSpacing: "-0.01em",
          }}
        >
          {title}
        </div>
        <div style={{ fontSize: 12, color: "var(--muted)" }}>{line}</div>
      </div>
    </div>
  );
}

function ModelDetail({
  model,
  selected,
  onBack,
  onSelect,
  onDuplicate,
  duplicateError,
  onDelete,
}: {
  model: ModelPortfolio;
  selected: boolean;
  onBack: () => void;
  onSelect: (id: string) => void;
  onDuplicate: () => void;
  duplicateError: string | null;
  onDelete: () => void;
}) {
  // Built-ins are a shared, read-only library — you fork them to customize.
  // User-owned ("custom") models are editable/deletable in place.
  const isCustom = model.isCustom === true;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
  const hasNotes = Boolean(model.horizon) || model.pros.length > 0 || model.cons.length > 0;
  return (
    <div className="screen">
      <div className="topbar">
        <button className="icon-btn" onClick={onBack} aria-label="Back" style={{ marginRight: 8 }}>
          <svg
            width="13"
            height="13"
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
        <div className="brand" style={{ flex: 1 }}>
          <span>{model.name}</span>
        </div>
      </div>

      <div style={{ padding: "4px 20px 8px" }}>
        <div style={{ fontSize: 13, color: "var(--muted)", marginBottom: 4 }}>{model.tagline}</div>
        <p
          style={{
            fontSize: 14,
            color: "var(--ink-soft)",
            lineHeight: 1.5,
            margin: "8px 0 0",
          }}
        >
          {model.blurb}
        </p>
      </div>

      {model.rules || model.unreadable ? (
        <div className="section" style={{ marginTop: 14 }}>
          <div className="card">
            {model.rules ? (
              <RulesOutline rules={model.rules} />
            ) : (
              <div className="rule-summary">{UNREADABLE_TARGET}</div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="section" style={{ marginTop: 14 }}>
            <div className="card">
              <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
                <ModelDonut mix={model.mix} size={92} thickness={14} />
                <div style={{ flex: 1 }}>
                  {model.mix.map((m) => (
                    <div
                      key={m.label}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        marginBottom: 5,
                        fontSize: 12.5,
                      }}
                    >
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: "50%",
                          background: m.color,
                        }}
                      ></span>
                      <span style={{ flex: 1, fontWeight: 500 }}>{m.label}</span>
                      <span className="num" style={{ color: "var(--muted)" }}>
                        {m.pct.toFixed(0)}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          <div className="section">
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr 1fr",
                gap: 8,
              }}
            >
              {[
                {
                  lbl: "EXPECTED RETURN",
                  val: `${model.expectedReturn.toFixed(1)}%`,
                  color: "var(--gain)",
                },
                {
                  lbl: "VOLATILITY",
                  val: `${model.expectedVol.toFixed(1)}%`,
                  color: "var(--ink)",
                },
                {
                  lbl: "BLENDED TER",
                  val: terText(model),
                  color: "var(--ink)",
                },
              ].map((s) => (
                <div
                  key={s.lbl}
                  className="card-soft"
                  style={{ padding: "10px 12px", textAlign: "left" }}
                >
                  <div
                    style={{
                      fontSize: 9.5,
                      fontFamily: "var(--font-mono)",
                      color: "var(--muted)",
                      letterSpacing: "0.04em",
                      marginBottom: 2,
                    }}
                  >
                    {s.lbl}
                  </div>
                  <div className="num" style={{ fontSize: 16, fontWeight: 500, color: s.color }}>
                    {s.val}
                  </div>
                </div>
              ))}
            </div>
            {model.estimate && (
              <div
                style={{
                  fontSize: 11,
                  color: "var(--muted)",
                  lineHeight: 1.5,
                  padding: "8px 4px 0",
                  fontFamily: "var(--font-mono)",
                }}
              >
                ⓘ Estimated from the mix using long-run assumptions per asset class, not guarantees.
                {model.estimate.terCoverage > 0 && model.estimate.terCoverage < 100
                  ? ` TER known for ${model.estimate.terCoverage}% of the mix.`
                  : ""}
                {model.estimate.unclassifiedPct > 0
                  ? ` ${model.estimate.unclassifiedPct}% of the mix has no known asset class and is counted as mixed.`
                  : ""}
              </div>
            )}
          </div>
        </>
      )}

      {/* A user's own template has no horizon, pros or cons: each shows only when set,
          and the card only when one is. */}
      {hasNotes && (
        <div className="section">
          <div className="card">
            <div style={{ display: "flex", gap: 16, fontSize: 12.5 }}>
              {model.horizon && (
                <div>
                  <div style={NOTE_LABEL}>HORIZON</div>
                  <div style={{ fontWeight: 500 }}>{model.horizon}</div>
                </div>
              )}
              <div>
                <div style={NOTE_LABEL}>RISK</div>
                <div style={{ fontWeight: 500, textTransform: "capitalize" }}>{model.risk}</div>
              </div>
            </div>

            {(model.pros.length > 0 || model.cons.length > 0) && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 14,
                  marginTop: 12,
                }}
              >
                {model.pros.length > 0 && (
                  <div>
                    <div style={{ ...NOTE_HEADING, color: "var(--gain)" }}>Pros</div>
                    {model.pros.map((p) => (
                      <div key={p} style={NOTE_ITEM}>
                        + {p}
                      </div>
                    ))}
                  </div>
                )}
                {model.cons.length > 0 && (
                  <div>
                    <div style={{ ...NOTE_HEADING, color: "var(--loss)" }}>Cons</div>
                    {model.cons.map((c) => (
                      <div key={c} style={NOTE_ITEM}>
                        − {c}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="section" style={{ marginTop: 4 }}>
        <button
          className="btn primary full"
          onClick={() => {
            onSelect(model.id);
            onBack();
          }}
          disabled={selected}
        >
          {selected ? "● Currently your target" : "Set as my target allocation"}
          {!selected && <Icon name="arrowRight" size={13} />}
        </button>
        {!isCustom && (
          <button className="btn ghost full" style={{ marginTop: 8 }} onClick={onDuplicate}>
            <Icon name="copy" size={13} /> Duplicate to customize
          </button>
        )}
        {duplicateError && (
          <div
            role="alert"
            style={{
              color: "var(--loss)",
              fontSize: 12.5,
              padding: "8px 12px",
              marginTop: 8,
              background: "var(--loss-soft, rgba(220,38,38,0.08))",
              borderRadius: 8,
            }}
          >
            {duplicateError}
          </div>
        )}
        {isCustom && !model.unreadable && (
          <button
            className="btn ghost full"
            style={{ marginTop: 8 }}
            onClick={() => setEditing(true)}
          >
            <Icon name="pencil" size={13} /> Edit template
          </button>
        )}
        {isCustom && (
          <button
            className="btn ghost full"
            style={{ marginTop: 8, color: "var(--loss)" }}
            onClick={() => setConfirmDelete(true)}
          >
            <Icon name="trash" size={13} /> Delete this template
          </button>
        )}
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete template?"
        message={`Permanently delete "${model.name}". This can't be undone.`}
        confirmLabel="Delete template"
        onConfirm={() => {
          setConfirmDelete(false);
          onDelete();
        }}
        onCancel={() => setConfirmDelete(false)}
      />

      {model.rules && (
        <RulesSheet
          open={editing}
          model={model}
          onClose={() => setEditing(false)}
          onSaved={() => invalidate("/api/models")}
        />
      )}
      {isCustom && !model.rules && !model.unreadable && (
        <TemplateSheet
          open={editing}
          model={model}
          onClose={() => setEditing(false)}
          onSaved={() => invalidate("/api/models")}
        />
      )}
    </div>
  );
}

const NOTE_LABEL: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 10.5,
  fontFamily: "var(--font-mono)",
  letterSpacing: "0.04em",
  marginBottom: 2,
};
const NOTE_HEADING: React.CSSProperties = { fontSize: 11, fontWeight: 500, marginBottom: 6 };
const NOTE_ITEM: React.CSSProperties = {
  fontSize: 12,
  lineHeight: 1.4,
  marginBottom: 4,
  color: "var(--ink-soft)",
};
