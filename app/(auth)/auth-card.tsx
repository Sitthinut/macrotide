// Shared look for the auth screens (sign-in, OAuth consent): the warm landing
// ground, the centered card and its buttons. Inline style objects, matching the
// login screen they came from.
import { BrandMark } from "@/components/BrandMark";

// Brand lockup — the mark + wordmark, matching the landing header (BrandMark +
// "Macrotide"). On the main login screen it's a link home (`asLink`); on the
// mandatory passkey step it's static so a click can't abandon a half-created
// account.
export function BrandLockup({ asLink }: { asLink: boolean }) {
  const inner = (
    <>
      <BrandMark size={26} />
      <span style={wordmark}>Macrotide</span>
    </>
  );
  return asLink ? (
    <a href="/" style={brandLockup} aria-label="Macrotide — home">
      {inner}
    </a>
  ) : (
    <div style={brandLockup}>{inner}</div>
  );
}

export const shell: React.CSSProperties = {
  minHeight: "100vh",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "32px 16px",
  // Warm marketing ground (`--bg`/tokens come from `.mt-landing-root`, applied
  // on this element) so login feels continuous with the landing.
  background: "var(--bg)",
  color: "var(--ink)",
  fontFamily: "var(--mt-font-sans)",
  letterSpacing: "-0.012em",
};

export const card: React.CSSProperties = {
  width: "100%",
  maxWidth: 380,
  background: "var(--paper)",
  border: "1px solid var(--line)",
  borderRadius: "var(--mt-r-lg)",
  padding: "32px 24px 24px",
  boxShadow: "0 24px 48px -28px rgba(20, 20, 18, 0.18)",
  textAlign: "center",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: 12,
};

export const brandLockup: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 9,
  marginBottom: 4,
  color: "var(--ink)",
  textDecoration: "none",
};

export const wordmark: React.CSSProperties = {
  fontSize: 22,
  fontWeight: 600,
  letterSpacing: "-0.03em",
};

export const tagline: React.CSSProperties = {
  fontSize: 14,
  color: "var(--muted)",
  lineHeight: 1.5,
  marginBottom: 12,
};

export const baseBtn: React.CSSProperties = {
  width: "100%",
  // Match the in-app button geometry (globals.css `.btn`): rounded-rect, not the
  // landing's pill. The passkey primary stays accent-green (see `primary`); the
  // other actions use the app's neutral/ghost treatments below.
  padding: "11px 18px",
  borderRadius: "var(--r-md)",
  fontSize: 14,
  fontWeight: 500,
  fontFamily: "var(--font-sans)",
  letterSpacing: "-0.01em",
  cursor: "pointer",
  transition: "opacity 0.15s",
  border: "1px solid transparent",
};

export const primary: React.CSSProperties = {
  ...baseBtn,
  background: "var(--accent)",
  color: "white",
};

export const ghost: React.CSSProperties = {
  ...baseBtn,
  background: "transparent",
  color: "var(--muted)",
};

// "Continue with …" sign-in buttons: outlined, with the method's icon.
export const methodBtn: React.CSSProperties = {
  ...baseBtn,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 9,
  background: "transparent",
  color: "var(--ink)",
  borderColor: "var(--line)",
};

// "Create account" — a quiet, muted text link under the sign-in buttons (not a
// button), with a little breathing room above it.
export const textLink: React.CSSProperties = {
  width: "100%",
  background: "transparent",
  border: 0,
  color: "var(--muted)",
  fontSize: 13.5,
  fontWeight: 500,
  fontFamily: "var(--font-sans)",
  letterSpacing: "-0.01em",
  cursor: "pointer",
  padding: "2px 0",
  marginTop: 6,
  textAlign: "center",
};

// "Explore the demo" — accent-green so the no-commitment entry stands out.
export const demoBtn: React.CSSProperties = {
  ...baseBtn,
  background: "transparent",
  color: "var(--accent)",
};

// Plain horizontal rule separating the sign-in block from the demo.
export const rule: React.CSSProperties = {
  width: "100%",
  height: 1,
  background: "var(--line)",
  margin: "6px 0",
};

export const input: React.CSSProperties = {
  width: "100%",
  padding: "12px 14px",
  borderRadius: "var(--mt-r-md)",
  background: "var(--paper)",
  border: "1px solid var(--line)",
  color: "var(--ink)",
  fontSize: 14,
  fontFamily: "var(--mt-font-sans)",
  marginBottom: 8,
  boxSizing: "border-box",
};

export const fieldError: React.CSSProperties = {
  width: "100%",
  fontSize: 12,
  color: "var(--loss)",
  textAlign: "left",
  marginTop: -4,
  marginBottom: 8,
};
export const errBanner: React.CSSProperties = {
  width: "100%",
  fontSize: 12,
  background: "rgba(209, 69, 69, 0.08)",
  color: "var(--loss)",
  borderRadius: 8,
  padding: "8px 12px",
  textAlign: "left",
};

export const consentNote: React.CSSProperties = {
  fontSize: 12,
  color: "var(--muted)",
  lineHeight: 1.5,
  margin: "8px 0 2px",
};

export const legalLink: React.CSSProperties = {
  color: "var(--accent)",
  textDecoration: "underline",
};

export const hint: React.CSSProperties = {
  fontSize: 12,
  color: "var(--muted)",
  lineHeight: 1.5,
  // Negative margin offsets the card's 12px flex gap so the caption hugs the
  // demo button it describes (net ~6px).
  marginTop: -6,
};

export const footer: React.CSSProperties = {
  marginTop: 20,
  fontFamily: "var(--mt-font-mono)",
  fontSize: 11,
  letterSpacing: "0.04em",
  color: "var(--muted-2)",
};
