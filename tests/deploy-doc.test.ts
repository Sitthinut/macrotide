// The app takes a visitor's address from CF-Connecting-IP first, so a documented
// proxy that isn't Cloudflare has to drop the one a visitor sends.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { clientIp } from "@/lib/api/rate-limit";

it("the documented Caddy config doesn't pass on Cloudflare's headers from a visitor", () => {
  const doc = readFileSync("docs/how-to/deploy.md", "utf8");
  const proxies = doc.match(/^ *reverse_proxy [^{\n]*(?:\{\n[^}]*\})?/gm) ?? [];
  expect(proxies.length).toBeGreaterThan(0);
  for (const proxy of proxies) {
    const headers = new Headers({
      "cf-connecting-ip": "198.51.100.1", // what the visitor claims
      "x-forwarded-for": "203.0.113.5", // what Caddy saw
    });
    for (const [, name] of proxy.matchAll(/^ *header_up -(\S+)$/gm)) headers.delete(name);
    expect(clientIp(new Request("http://localhost", { headers }))).toBe("203.0.113.5");
  }
});
