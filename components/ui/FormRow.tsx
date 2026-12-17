// One labeled line of a sheet form: a mono caps label, the field, an optional hint.
export function FormRow({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  /** The field's id, so the label is a real <label> for it. */
  htmlFor?: string;
  children: React.ReactNode;
}) {
  const labelStyle: React.CSSProperties = {
    display: "block",
    fontSize: 11,
    fontFamily: "var(--font-mono)",
    color: "var(--muted)",
    letterSpacing: "0.04em",
    marginBottom: 6,
  };
  return (
    <div>
      {htmlFor ? (
        <label htmlFor={htmlFor} style={labelStyle}>
          {label.toUpperCase()}
        </label>
      ) : (
        <div style={labelStyle}>{label.toUpperCase()}</div>
      )}
      {children}
      {hint && <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>{hint}</div>}
    </div>
  );
}
