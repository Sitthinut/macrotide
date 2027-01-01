import path from "node:path";
import type { NextConfig } from "next";

const dev = process.env.NODE_ENV !== "production";

// What a page may load and where it may send anything: this app only, besides
// Cloudflare's sign-up check. If text ever slipped past
// React's escaping, the browser would still not carry data out. Next writes its
// page data as inline scripts, so `script-src` allows inline ones; a nonce would
// make every page dynamic. Dev needs eval and the hot-reload socket.
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? " ws: wss:" : ""}`,
  "frame-src https://challenges.cloudflare.com",
  "worker-src 'self' blob:",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Browsers honor this on top of OS-level permission prompts. Camera/mic/
  // geolocation aren't used today; passkey ("publickey-credentials-*") is.
  {
    key: "Permissions-Policy",
    value:
      "camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)",
  },
  // HSTS only meaningful behind HTTPS; production reverse proxy (Caddy) sets
  // its own, but we set a conservative one here too.
  { key: "Strict-Transport-Security", value: "max-age=15552000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // `next dev` otherwise writes a managed docs block into AGENTS.md on every
  // start. AGENTS.md is hand-maintained here, so keep the dev server out of it.
  agentRules: false,
  // Keep the dev-tools indicator in the bottom-right corner (out of the way of
  // the app's top-left nav and bottom-left content).
  devIndicators: {
    position: "bottom-right",
  },
  turbopack: {
    root: __dirname,
  },
  outputFileTracingRoot: path.join(__dirname),
  experimental: {
    // Upgrade reminders write their own block into AGENTS.md too, and stop an agent's first
    // `next dev` or `next build`. Renovate proposes upgrades here.
    agentUpgrade: false,
    // What proxy.ts may pass on: the same size it refuses by declared length.
    proxyClientMaxBodySize: "1mb",
  },
  outputFileTracingExcludes: {
    "/*": ["data/**/*"],
  },
  // Dev-only escape hatch: trust one extra origin when the dev server is reached
  // through a reverse proxy or remote host (Codespaces, a LAN IP, a tunnel, etc.)
  // instead of plain localhost. Set DEV_ALLOWED_ORIGIN in .env.local. No effect on
  // prod builds. See .env.example.
  allowedDevOrigins: process.env.DEV_ALLOWED_ORIGIN ? [process.env.DEV_ALLOWED_ORIGIN] : [],
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
