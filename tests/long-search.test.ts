// A pasted wall of text in a search box is searched by its first words.
import { expect, it } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { searchAssets } from "@/lib/db/queries/asset-search";
import { usSecurities } from "@/lib/db/schema";
import { boundedQuery, MAX_QUERY_CHARS } from "@/lib/search/bounded-query";
import { makeTestDbContext } from "@/tests/db-helpers";

const words = (first: string, n: number) =>
  [first, ...Array.from({ length: n }, (_, i) => `word${i}`)].join(" ");

it("keeps a query to its first characters, and a normal one as typed", () => {
  expect(boundedQuery("  low fee bonds ")).toBe("low fee bonds");
  expect(boundedQuery("x".repeat(5000))).toHaveLength(MAX_QUERY_CHARS);
});

it("answers in asset search", () => {
  const ctx = makeTestDbContext({});
  runWithDbContext(ctx, () => {
    ctx.marketDb
      .insert(usSecurities)
      .values(
        Array.from({ length: 2000 }, (_, i) => ({
          symbol: `EX${i}`,
          name: `Example company${i} word${i}`,
          securityType: "stock" as const,
        })),
      )
      .run();
    searchAssets({ query: "example" }); // builds the index
    const started = performance.now();
    expect(searchAssets({ query: words("example", 5000) }).items.length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
