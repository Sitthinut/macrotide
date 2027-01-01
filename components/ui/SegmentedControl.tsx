"use client";

import { type KeyboardEvent, useId, useRef } from "react";

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  /** A word or two beside the label, such as "Suggested". */
  note?: string;
  /** Ids of the text that explains this option, read out when it takes focus. */
  describedBy?: string;
}

/** A radio group drawn as joined buttons: arrow keys move the choice, Tab enters at the chosen. */
export function SegmentedControl<T extends string>({
  label,
  options,
  selected,
  onSelect,
  disabled = false,
  className = "method-tabs",
}: {
  label: string;
  options: readonly SegmentOption<T>[];
  selected: T | null;
  onSelect: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const at = options.findIndex((o) => o.value === selected);
  const move = (e: KeyboardEvent, i: number) => {
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!step) return;
    e.preventDefault();
    const next = (i + step + options.length) % options.length;
    onSelect(options[next].value);
    refs.current[next]?.focus();
  };
  return (
    <div
      className={className}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
    >
      {options.map((o, i) => (
        // biome-ignore lint/a11y/useSemanticElements: the segment is a styled button; a native radio input can't carry its look and states (the WAI-ARIA radio group pattern).
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === selected}
          aria-describedby={o.describedBy}
          data-active={o.value === selected}
          disabled={disabled}
          tabIndex={i === (at < 0 ? 0 : at) ? 0 : -1}
          onClick={() => onSelect(o.value)}
          onKeyDown={(e) => move(e, i)}
        >
          {o.label}
          {o.note && <span className="segment-note"> {o.note}</span>}
        </button>
      ))}
    </div>
  );
}

export interface Choice<T extends string> {
  value: T;
  label: string;
  /** What choosing this does, in one sentence. */
  hint?: string;
  /** A control this choice needs, shown in the hint's place. */
  control?: React.ReactNode;
}

/**
 * A `SegmentedControl` with the chosen option's hint (or control) under it. Every option's
 * note shares one grid cell, so the field is always as tall as its tallest note and
 * nothing in the form moves when the choice changes.
 */
export function ChoiceField<T extends string>({
  label,
  choices,
  value,
  onChange,
  disabled,
}: {
  label: string;
  choices: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <>
      <SegmentedControl
        label={label}
        options={choices.map((c) => ({
          value: c.value,
          label: c.label,
          describedBy: c.hint ? `${id}-${c.value}` : undefined,
        }))}
        selected={value}
        onSelect={onChange}
        disabled={disabled}
      />
      <div className="choice-notes">
        {choices.map((c) => (
          <div key={c.value} id={`${id}-${c.value}`} data-active={c.value === value}>
            {c.control ?? c.hint}
          </div>
        ))}
      </div>
    </>
  );
}
