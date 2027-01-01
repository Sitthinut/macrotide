"use client";

// Macrotide — public marketing landing.
//
// Rendered by `/app/page.tsx` when there is no session and no demo cookie.
// This is the single source of the product pitch — the in-app onboarding does
// NOT duplicate this copy. CTAs route to real auth (/login) or start a real
// demo session via `/api/demo`; there is no simulated brokerage flow here.
//
// Honesty rule: anything not yet shipped is described as planned, never
// present. Status table is the README; intent is product-direction.md.
//
// Image-slot strategy: render project-local screenshots and media assets,
// with a generic placeholder only if an expected asset is missing.

import Image from "next/image";
import { useRouter } from "next/navigation";
import { type CSSProperties, type ReactNode, useState } from "react";

import { LandingFooter, LandingHeader } from "./LandingChrome";
import { PhoneFrame } from "./PhoneFrame";
import "./landing.css";

/* ============================================================
 * <ScreenSlot> — show a real screenshot, fall back to a coded
 * mockup if the file isn't there yet.
 *
 * Capture spec for phones: 390 × 784 logical @ DPR 3 → 1170 × 2352
 * PNG. The shorter height deducts the ~5.35% of the screen cutout
 * where the bezel SVG's Dynamic Island sits — the time +
 * signal/wifi/battery icons end above the island and so are also
 * clear of the image (handled in landing.css).
 * ============================================================ */
function ScreenSlot({ src, alt, fallback }: { src: string; alt: string; fallback: ReactNode }) {
  const [errored, setErrored] = useState(false);
  if (errored) return <>{fallback}</>;
  return (
    // Plain <img> (not next/image) on purpose — decorative, lives inside an
    // aspect-locked container, and we need the cheap `onError` swap.
    // biome-ignore lint/performance/noImgElement: see comment above
    <img src={src} alt={alt} onError={() => setErrored(true)} />
  );
}

/* ============================================================
 * <ImageSlot> — placeholder for screenshots and media assets.
 *
 *   <ImageSlot kind="real">
 *     <img src="/landing/portfolio.png" alt="" />
 *   </ImageSlot>
 *
 * Drop an <img> or <video> in as a child.
 * ============================================================ */
interface ImageSlotProps {
  kind?: "real" | "decorative";
  className?: string;
  children?: ReactNode;
  decorative?: boolean;
  style?: CSSProperties;
}

function ImageSlot({
  kind = "real",
  className = "",
  children,
  decorative = false,
  style,
}: ImageSlotProps) {
  const label = kind === "real" ? "Screenshot unavailable" : "Image unavailable";
  const showPlaceholder = !children;
  return (
    <figure
      className={`mt-imgslot ${className}`}
      data-shot={kind}
      aria-hidden={decorative ? "true" : undefined}
      style={style}
    >
      {children}
      {showPlaceholder ? (
        <div className="mt-imgslot-inner">
          <span className="mt-imgslot-kind">{label}</span>
        </div>
      ) : null}
    </figure>
  );
}

/* ============================================================
 * Tiny inline icons
 * ============================================================ */
function ArrowIcon() {
  return (
    <svg
      className="mt-arrow"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="5" y1="12" x2="19" y2="12" />
      <polyline points="13 6 19 12 13 18" />
    </svg>
  );
}

/* ============================================================
 * Hero — center-aligned, single short headline, visual stage
 * ============================================================ */
function Hero({ onSignIn, onDemo, demoBusy }: HeroProps) {
  return (
    <section id="top" className="mt-hero">
      <div className="mt-container mt-narrow">
        <div className="mt-eyebrow">
          <span className="mt-eyebrow-dot" aria-hidden="true" />
          Open source · For investors in Thailand
        </div>

        <h1 className="mt-h1">
          The investing
          <br />
          backend for <em>agents.</em>
        </h1>

        <p className="mt-lede">
          Give every agent you use a single source of truth for your portfolio, plan and market
          data.
        </p>

        <div className="mt-cta-row">
          <button type="button" className="mt-btn mt-btn-primary mt-btn-lg" onClick={onSignIn}>
            Get started
            <ArrowIcon />
          </button>
          <button
            type="button"
            className="mt-btn mt-btn-secondary mt-btn-lg"
            onClick={onDemo}
            disabled={demoBusy}
          >
            {demoBusy ? "Loading the demo…" : "Explore the demo"}
          </button>
        </div>

        <div className="mt-micro-trust">
          <span>Never trades</span>
          <span>Self-hostable</span>
          <span>Your data is never sold</span>
        </div>
      </div>

      <div className="mt-container">
        <div className="mt-hero-stage">
          <ImageSlot kind="decorative" className="mt-hero-image" decorative>
            <Image
              src="/landing/hero-tide.jpg"
              alt=""
              width={1672}
              height={941}
              priority
              sizes="(max-width: 720px) calc(100vw - 44px), min(100vw - 64px, 1120px)"
            />
          </ImageSlot>
          <div
            className="mt-hero-phone"
            aria-hidden="true"
            // Portfolio screenshot is light-themed; `--phone-screen-bg` paints
            // the status-bar strip in the same colour as the app's light `--bg`
            // so there's no seam where the image meets the bezel zone. Bezel
            // mode "light" → dark icons readable on the light strip.
            style={{ "--phone-screen-bg": "#f8f8f9" } as CSSProperties}
          >
            <PhoneFrame mode="light">
              <ScreenSlot
                src="/landing/mobile-portfolio.png"
                alt="Macrotide portfolio screen"
                fallback={<PhonePortfolio />}
              />
            </PhoneFrame>
          </div>
          <div className="mt-hero-overlays" aria-hidden="true">
            <div className="mt-hero-overlay mt-overlay-tl">
              <div className="mt-ov-head">
                <span className="mt-ov-label">Vs MSCI ACWI</span>
                <span className="mt-ov-badge mt-ov-badge-good">1Y</span>
              </div>
              <div className="mt-ov-value">
                −0.4<span className="mt-ov-unit">pp</span>
              </div>
              <svg className="mt-ov-spark" viewBox="0 0 120 22" preserveAspectRatio="none">
                <path
                  d="M0,18 L20,17 L40,18 L60,13 L80,14 L100,8 L120,5"
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
              <div className="mt-ov-note">Close to the index, after fees</div>
            </div>
            <div className="mt-hero-overlay mt-overlay-br">
              <div className="mt-ov-head">
                <span className="mt-ov-label">Blended fee</span>
              </div>
              <div className="mt-ov-value">
                0.74<span className="mt-ov-unit">% / yr</span>
              </div>
              <div className="mt-ov-note">Across every fund you hold</div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

interface HeroProps {
  onSignIn: () => void;
  onDemo: () => void;
  demoBusy: boolean;
}

/* ============================================================
 * Trust strip
 * ============================================================ */
function TrustStrip() {
  const items = [
    "Open source (MIT)",
    "Connects to any agent via MCP",
    "Never trades or moves money",
    "Fund data from the Thai SEC",
  ];
  return (
    <section className="mt-trust-strip">
      <div className="mt-container">
        <div className="mt-trust-row">
          {items.map((t) => (
            <div className="mt-trust-item" key={t}>
              <span className="mt-trust-pin" aria-hidden="true" />
              {t}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * Feature mockups — coded mini-UIs (not screenshots).
 *
 * Each zooms into the single element that sells the feature, so it stays
 * legible at card size. Numbers mirror the demo portfolio; they illustrate
 * shipped capability, not live data.
 * ============================================================ */
function HealthMock() {
  const rows: Array<{ name: string; val: string; pct: number; tone: "ok" | "warn" }> = [
    { name: "Off target", val: "12.4pp", pct: 70, tone: "warn" },
    { name: "Blended fee", val: "0.74% / yr", pct: 55, tone: "ok" },
    { name: "Top holding", val: "28%", pct: 38, tone: "ok" },
    { name: "Cash", val: "3.4%", pct: 22, tone: "ok" },
  ];
  return (
    <div className="mt-mock mt-mock-health" aria-hidden="true">
      <div className="mt-mock-top">
        <span className="mt-mock-label">Portfolio health</span>
      </div>
      <div className="mt-mock-headline">Your mix is 12.4pp off your target</div>
      <div className="mt-mock-rows">
        {rows.map((r) => (
          <div className="mt-mock-row" key={r.name}>
            <span className="mt-mock-row-name">{r.name}</span>
            <span className={`mt-mock-bar mt-mock-bar-${r.tone}`}>
              <span style={{ width: `${r.pct}%` }} />
            </span>
            <span className="mt-mock-row-val">{r.val}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function PerformanceMock() {
  // two hand-tuned series over the same window; portfolio (green) vs MSCI ACWI (dashed)
  const you = "M2,74 L24,70 L46,72 L70,60 L94,62 L118,56 L142,58 L168,46 L192,48 L216,36 L240,30";
  const bench = "M2,76 L24,73 L46,74 L70,68 L94,69 L118,57 L142,55 L168,48 L192,46 L216,35 L240,27";
  return (
    <div className="mt-mock mt-mock-perf" aria-hidden="true">
      <div className="mt-mock-top">
        <span className="mt-mock-label">Performance · 1Y</span>
      </div>
      <div className="mt-perf-readout">
        <span className="mt-perf-chip mt-perf-you">
          <span className="mt-perf-key" /> You <strong>+10.8%</strong>
        </span>
        <span className="mt-perf-chip mt-perf-bench">
          <span className="mt-perf-key" /> MSCI ACWI <strong>+11.2%</strong>
        </span>
      </div>
      <svg
        className="mt-perf-svg"
        viewBox="0 0 242 84"
        preserveAspectRatio="none"
        role="img"
        aria-label="A portfolio beside the MSCI ACWI index over one year"
      >
        <defs>
          <linearGradient id="mtPerfFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={`${you} L240,84 L2,84 Z`} fill="url(#mtPerfFill)" stroke="none" />
        <path
          d={bench}
          fill="none"
          stroke="var(--muted-2)"
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />
        <path d={you} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
      </svg>
    </div>
  );
}

function ChangeMock() {
  return (
    <div className="mt-mock mt-mock-change" aria-hidden="true">
      <div className="mt-mock-top">
        <span className="mt-mock-label">Recent changes</span>
      </div>
      <div className="mt-change-card">
        <div className="mt-change-head">
          <span className="mt-change-kind">Claude</span>
          Added 1 transaction
        </div>
        <div className="mt-change-diff">
          <span className="mt-diff-fund">Bought EXAMPLE-FUND-A</span>
          <span className="mt-diff-amt">฿15,000</span>
        </div>
        <div className="mt-change-actions">
          <span className="mt-mini-btn">Undo</span>
        </div>
      </div>
      <div className="mt-change-foot">Only when you ask · never a trade</div>
    </div>
  );
}

/* ============================================================
 * Coded phone screens — realistic mobile mockups (not screenshots).
 * Decorative; numbers mirror the demo portfolio.
 * ============================================================ */
function PhoneTabs() {
  return (
    <div className="mt-tabbar">
      {["Portfolio", "Explore", "Journal"].map((t, i) => (
        <span className={`mt-tab${i === 0 ? " mt-tab-on" : ""}`} key={t}>
          <span className="mt-tab-dot" />
          {t}
        </span>
      ))}
    </div>
  );
}

function PhonePortfolio() {
  return (
    <div className="mt-screen mt-screen-dark" aria-hidden="true">
      <div className="mt-screen-head">
        <span className="mt-screen-title">Portfolio</span>
        <span className="mt-screen-ava">DU</span>
      </div>
      <div className="mt-screen-body">
        <div className="mt-sc-label">Combined balance · 3 portfolios</div>
        <div className="mt-sc-balance">
          ฿1,284,734<span className="mt-sc-balance-dec">.89</span>
        </div>
        <div className="mt-sc-delta">▲ ฿129,205 · +11.2% all-time</div>
        <div className="mt-sc-card">
          <span className="mt-mock-label">Top thing to know</span>
          <span className="mt-sc-headline">Your mix is 12.4pp off your target</span>
        </div>
        <div className="mt-sc-alloc">
          <span style={{ flex: "80.7", background: "var(--accent)" }} />
          <span style={{ flex: "13.9", background: "#d9920a" }} />
          <span style={{ flex: "3.4", background: "var(--accent-2)" }} />
          <span style={{ flex: "2.0", background: "var(--muted-2)" }} />
        </div>
        <div className="mt-sc-legend">
          <span>
            <i style={{ background: "var(--accent)" }} />
            Stocks 80.7%
          </span>
          <span>
            <i style={{ background: "#d9920a" }} />
            Bonds 13.9%
          </span>
        </div>
      </div>
      <PhoneTabs />
    </div>
  );
}

/* ============================================================
 * What it does — three feature cards (live only)
 * ============================================================ */
function WhatItDoes() {
  return (
    <section id="what" className="mt-section">
      <div className="mt-container">
        <div className="mt-section-head">
          <div className="mt-section-eyebrow">What it does today</div>
          <h2 className="mt-h2">
            Facts your agents can <em>rely on</em>.
          </h2>
          <p className="mt-section-lead">
            An agent can already research, reason and explain. Macrotide gives it a reliable record,
            and does the calculations that must come out the same every time.
          </p>
        </div>

        <div className="mt-feature-grid">
          <article className="mt-feature">
            <div className="mt-feature-img mt-feature-mock">
              <HealthMock />
            </div>
            <div className="mt-feature-body">
              <h3 className="mt-feature-title">Your whole portfolio, checked</h3>
              <p className="mt-feature-text">
                Thai funds, US stocks and ETFs, and cash in one record, with the distance from your
                target, blended fee, concentration and cash worked out for you.
              </p>
            </div>
          </article>

          <article className="mt-feature">
            <div className="mt-feature-img mt-feature-mock">
              <PerformanceMock />
            </div>
            <div className="mt-feature-body">
              <h3 className="mt-feature-title">Performance vs your index</h3>
              <p className="mt-feature-text">
                Your return beside a global, US, Japanese or Thai index over the same dates, in baht
                and with dividends reinvested.
              </p>
            </div>
          </article>

          <article className="mt-feature">
            <div className="mt-feature-img mt-feature-mock">
              <ChangeMock />
            </div>
            <div className="mt-feature-body">
              <h3 className="mt-feature-title">Every change logged</h3>
              <p className="mt-feature-text">
                Each agent gets the access you choose: to read, to add, or also to edit. See what it
                changed, and undo it.
              </p>
            </div>
          </article>
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * Agent spotlight — phone-shaped portrait shot + copy
 * ============================================================ */
function AgentSpotlight() {
  return (
    <section className="mt-section mt-section-tight">
      <div className="mt-container">
        <div className="mt-bigrow">
          <div className="mt-phone-wrap">
            <div
              className="mt-phone-device"
              aria-hidden="true"
              // The journal screenshot is dark-themed; backdrop colour matches the
              // dark app `--bg`. Bezel mode "dark" → light icons readable on
              // the dark strip.
              style={{ "--phone-screen-bg": "#0c0d0f" } as CSSProperties}
            >
              <PhoneFrame mode="dark">
                <ScreenSlot
                  src="/landing/mobile-journal.png"
                  alt="A written investing plan in Macrotide"
                  fallback={<ImageSlot kind="real" />}
                />
              </PhoneFrame>
            </div>
          </div>
          <div className="mt-bigrow-copy">
            <div className="mt-kicker">One record, any agent</div>
            <h3 className="mt-h3">Your agent reasons. Macrotide keeps the record.</h3>
            <p className="mt-p">
              Connect Claude, Claude Code, Codex or another app that supports MCP, and it can read
              your portfolio, plan and journal. Because the plan and the reasons behind it live
              here, a new agent can pick up where the last one left off.
            </p>
            <p className="mt-p">
              Agents quote figures Macrotide calculated from your own ledger. If a number isn't
              known, it says so instead of guessing.
            </p>
            <a
              className="mt-quiet-link"
              href="https://github.com/Sitthinut/macrotide/blob/main/docs/how-to/connect-an-app.md"
              target="_blank"
              rel="noreferrer"
            >
              See how to connect an agent →
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * Desktop view — centred copy + CSS MacBook with portfolio shot.
 *
 * Structure (`.mt-macbook` / `-screen` / `-display` / `-base` /
 * `-trackpad-notch`) and copy are taken straight from the Claude
 * Design hand-off (`investment-agent/project/Landing Page.html`).
 * ============================================================ */
function DesktopView() {
  return (
    // Regular (non-tight) section padding so the warm-bg breathing room after
    // the screenshot reads as a deliberate pause before the next section flips
    // to var(--paper).
    <section className="mt-section">
      <div className="mt-container">
        <div className="mt-section-head">
          <div className="mt-section-eyebrow">Same product · bigger canvas</div>
          <h2 className="mt-h2">
            Every angle, in <em>one window</em>.
          </h2>
          <p className="mt-section-lead">
            On a laptop, allocation, drift, fees and performance against an index share one screen.
            The same numbers as on your phone, and the same ones your agents read.
          </p>
        </div>
        <div className="mt-mac-window" aria-hidden="true">
          <ScreenSlot
            src="/landing/desktop-portfolio.png"
            alt="Macrotide on desktop"
            fallback={<ImageSlot kind="real" />}
          />
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * How it works — four steps
 * ============================================================ */
const STEPS: Array<{ num: string; name: string; body: string }> = [
  {
    num: "01",
    name: "Record",
    body: "Bring in what you own from a screenshot, a paste, a CSV file, or by hand, and check it before it's saved.",
  },
  {
    num: "02",
    name: "Connect",
    body: "Sign in to Macrotide from the agent you already use, and choose what it may do.",
  },
  {
    num: "03",
    name: "Ask",
    body: "Ask how far you are from your plan, what you pay in fees, or which fund tracks an index for less.",
  },
  {
    num: "04",
    name: "Look",
    body: "Open the app to see your portfolio at a glance, compare funds on cost, and review what agents changed.",
  },
];

function HowItWorks() {
  return (
    <section id="how" className="mt-section mt-loop">
      <div className="mt-container">
        <div className="mt-section-head">
          <div className="mt-section-eyebrow">How it works</div>
          <h2 className="mt-h2">
            Record. Connect. Ask. <em className="mt-em-blue">Look.</em>
          </h2>
          <p className="mt-section-lead">
            Agents are for recording, checking and comparing. The app is for looking.
          </p>
        </div>

        <div className="mt-loop-list">
          {STEPS.map((s) => (
            <div className="mt-loop-item" key={s.name}>
              <div className="mt-loop-num">Step {s.num}</div>
              <h3 className="mt-loop-h">{s.name}</h3>
              <p className="mt-loop-text">{s.body}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * Open source — no faux stats
 * ============================================================ */
function OpenSource() {
  return (
    <section id="open" className="mt-section mt-open-source">
      <div className="mt-container mt-narrow">
        <div className="mt-section-head" style={{ marginBottom: 0 }}>
          <div className="mt-section-eyebrow">Built honestly</div>
          <h2 className="mt-h2">
            Open by default. <em>Yours</em> by default.
          </h2>
          <p className="mt-section-lead">
            Macrotide is a personal-use experiment, soft-public for family and friends. The code is
            public, your data is never sold, and Macrotide never trades or moves money.
          </p>
        </div>

        <div className="mt-os-badges">
          <div className="mt-os-badge">
            <span className="mt-os-v">MIT</span>
            <span className="mt-os-l">License</span>
          </div>
          <div className="mt-os-badge">
            <span className="mt-os-v">Self-host</span>
            <span className="mt-os-l">On your own server</span>
          </div>
          <div className="mt-os-badge">
            <span className="mt-os-v">Passkey</span>
            <span className="mt-os-l">Sign-in</span>
          </div>
          <div className="mt-os-badge">
            <span className="mt-os-v">MCP</span>
            <span className="mt-os-l">For any agent</span>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * Final CTA
 * ============================================================ */
function FinalCta({ onSignIn, onDemo, demoBusy }: HeroProps) {
  return (
    <section className="mt-final-cta">
      <div className="mt-container mt-narrow">
        <h2 className="mt-h2-final">
          See whether you're <em>actually</em>
          <br />
          matching your index.
        </h2>
        <p className="mt-section-lead" style={{ marginInline: "auto" }}>
          Sign in with a passkey, or look around the demo first. The demo needs no account.
        </p>
        <div className="mt-cta-row" style={{ justifyContent: "center", marginTop: 32 }}>
          <button type="button" className="mt-btn mt-btn-primary mt-btn-lg" onClick={onSignIn}>
            Get started
            <ArrowIcon />
          </button>
          <button
            type="button"
            className="mt-btn mt-btn-secondary mt-btn-lg"
            onClick={onDemo}
            disabled={demoBusy}
          >
            {demoBusy ? "Loading the demo…" : "Explore the demo"}
          </button>
        </div>
      </div>
    </section>
  );
}

/* ============================================================
 * Footer
 * ============================================================ */
/* ============================================================
 * Top-level
 * ============================================================ */
export default function Landing() {
  const router = useRouter();
  const [demoBusy, setDemoBusy] = useState(false);

  function onSignIn() {
    router.push("/login");
  }

  async function onDemo() {
    setDemoBusy(true);
    try {
      const res = await fetch("/api/demo", { method: "POST" });
      if (!res.ok) throw new Error("demo start failed");
      router.replace("/");
    } catch {
      setDemoBusy(false);
    }
  }

  return (
    <div className="mt-landing-root">
      <LandingHeader />
      <main>
        <Hero onSignIn={onSignIn} onDemo={onDemo} demoBusy={demoBusy} />
        <TrustStrip />
        <WhatItDoes />
        <AgentSpotlight />
        <DesktopView />
        <HowItWorks />
        <OpenSource />
        <FinalCta onSignIn={onSignIn} onDemo={onDemo} demoBusy={demoBusy} />
      </main>
      <LandingFooter />
    </div>
  );
}
