import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callerKey,
  clientAddress,
  clientIp,
  globalRateLimit,
  isRateLimited,
  rateLimit,
  sharedRateLimit,
} from "./rate-limit";

const TEST_CFG = { scope: "test", limit: 3, windowMs: 1000 };

const globalForRl = globalThis as unknown as { __macrotideRateBuckets?: Map<string, unknown> };

afterEach(() => {
  globalForRl.__macrotideRateBuckets?.clear();
});

describe("rateLimit", () => {
  it("allows requests up to the limit", () => {
    expect(rateLimit("1.1.1.1", TEST_CFG).ok).toBe(true);
    expect(rateLimit("1.1.1.1", TEST_CFG).ok).toBe(true);
    expect(rateLimit("1.1.1.1", TEST_CFG).ok).toBe(true);
    const denied = rateLimit("1.1.1.1", TEST_CFG);
    expect(denied.ok).toBe(false);
    expect(denied.remaining).toBe(0);
  });

  it("scopes buckets per key", () => {
    rateLimit("1.1.1.1", TEST_CFG);
    rateLimit("1.1.1.1", TEST_CFG);
    rateLimit("1.1.1.1", TEST_CFG);
    expect(rateLimit("1.1.1.1", TEST_CFG).ok).toBe(false);
    // Different IP should still be allowed.
    expect(rateLimit("2.2.2.2", TEST_CFG).ok).toBe(true);
  });

  it("scopes buckets per scope", () => {
    rateLimit("1.1.1.1", TEST_CFG);
    rateLimit("1.1.1.1", TEST_CFG);
    rateLimit("1.1.1.1", TEST_CFG);
    // Same IP but different scope — fresh bucket.
    expect(rateLimit("1.1.1.1", { ...TEST_CFG, scope: "other" }).ok).toBe(true);
  });

  it("counts remaining requests", () => {
    expect(rateLimit("3.3.3.3", TEST_CFG).remaining).toBe(2);
    expect(rateLimit("3.3.3.3", TEST_CFG).remaining).toBe(1);
    expect(rateLimit("3.3.3.3", TEST_CFG).remaining).toBe(0);
  });
});

describe("globalRateLimit (IP-independent circuit breaker)", () => {
  const G = { scope: "ocr-global-test", limit: 3, windowMs: 1000 };

  it("trips on total volume regardless of caller — spoofed IPs share one budget", () => {
    // The per-IP limiter would let each of these through; the global breaker
    // counts them all against one bucket.
    expect(globalRateLimit(G).ok).toBe(true);
    expect(globalRateLimit(G).ok).toBe(true);
    expect(globalRateLimit(G).ok).toBe(true);
    expect(globalRateLimit(G).ok).toBe(false);
  });

  it("is independent per scope", () => {
    globalRateLimit(G);
    globalRateLimit(G);
    globalRateLimit(G);
    expect(globalRateLimit(G).ok).toBe(false);
    expect(globalRateLimit({ ...G, scope: "chat-global-test" }).ok).toBe(true);
  });
});

describe("sharedRateLimit", () => {
  const ALL = { scope: "shared-test", limit: 5, windowMs: 1000 };
  const PART = { scope: "part-test", limit: 2, windowMs: 1000 };
  const spend = (key: string, cost?: number) => sharedRateLimit(ALL, [{ key, cfg: PART }], cost).ok;

  it("gives each caller a part, and a refusal costs nobody else", () => {
    expect([spend("a"), spend("a"), spend("a"), spend("a")]).toEqual([true, true, false, false]);
    expect([spend("b"), spend("b"), spend("c")]).toEqual([true, true, true]);
    // All used up: "c" isn't charged for the refusal either.
    expect(spend("c")).toBe(false);
    expect(isRateLimited("c", PART)).toBe(false);
  });

  it("counts several at once, or none of them", () => {
    expect(spend("a", 2)).toBe(true);
    expect(spend("b", 2)).toBe(true);
    expect(spend("c", 2)).toBe(false);
    expect(spend("c", 1)).toBe(true);
  });
});

describe("isRateLimited", () => {
  it("reports the limit without counting a request", () => {
    expect(isRateLimited("9.9.9.9", TEST_CFG)).toBe(false);
    rateLimit("9.9.9.9", TEST_CFG);
    rateLimit("9.9.9.9", TEST_CFG);
    expect(isRateLimited("9.9.9.9", TEST_CFG)).toBe(false);
    rateLimit("9.9.9.9", TEST_CFG);
    expect(isRateLimited("9.9.9.9", TEST_CFG)).toBe(true);
    expect(isRateLimited("9.9.9.9", TEST_CFG)).toBe(true);
  });
});

describe("rateLimit eviction", () => {
  it("sweeps expired windows so caller-chosen keys can't grow the map forever", () => {
    vi.useFakeTimers();
    try {
      const cfg = { scope: "evict", limit: 1, windowMs: 1000 };
      for (let i = 0; i < 6000; i++) rateLimit(`k${i}`, cfg);
      const map = globalForRl.__macrotideRateBuckets as Map<string, unknown>;
      expect(map.size).toBe(6000);
      vi.advanceTimersByTime(1500);
      rateLimit("fresh", cfg);
      expect(map.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("clientIp", () => {
  const from = (headers: Record<string, string>) => new Request("http://localhost", { headers });
  const ip = (address: string) => clientIp(from({ "cf-connecting-ip": address }));

  it("counts an IPv6 /64 as one visitor, however the address is written", () => {
    const key = ip("2001:db8:1:2::1");
    for (const same of [
      "2001:db8:1:2:ffff:ffff:ffff:ffff",
      "2001:0DB8:0001:0002:0000:0000:0000:0009",
      "2001:db8:1:2:0:0:198.51.100.7",
      "[2001:db8:1:2::5]",
      "2001:db8:1:2::5%eth0",
    ]) {
      expect(ip(same), same).toBe(key);
    }
    expect(ip("2001:db8:1:3::1")).not.toBe(key);
    expect(ip("2001:db8::1")).not.toBe(ip("2001:db8:0:1::1"));
  });

  it("counts an IPv4 address written as IPv6 as that address", () => {
    for (const mapped of ["::ffff:192.0.2.1", "::FFFF:c000:201", "0:0:0:0:0:ffff:192.0.2.1"]) {
      expect(ip(mapped), mapped).toBe("192.0.2.1");
    }
    expect(ip("::ffff:192.0.2.2")).not.toBe("192.0.2.1");
  });

  it("leaves IPv4 and anything else as sent", () => {
    for (const other of ["192.0.2.1", "unknown", "not:an:address", "::1::2"]) {
      expect(ip(other)).toBe(other);
    }
    expect(clientIp(from({ "x-forwarded-for": "2001:db8:1:2::9, 10.0.0.1" }))).toBe(
      ip("2001:db8:1:2::1"),
    );
    expect(clientIp(from({}))).toBe("local");
  });

  it("keeps the full address for services that need it", () => {
    expect(clientAddress(from({ "cf-connecting-ip": "2001:db8:1:2::9" }))).toBe("2001:db8:1:2::9");
  });

  it("is the key only for someone without an account", () => {
    const req = from({ "cf-connecting-ip": "192.0.2.1" });
    expect(callerKey(req, null)).toBe("192.0.2.1");
    expect(callerKey(req, "alice")).not.toBe(callerKey(req, "bob"));
    expect(callerKey(req, "alice")).toBe(
      callerKey(from({ "cf-connecting-ip": "192.0.2.2" }), "alice"),
    );
  });
});
