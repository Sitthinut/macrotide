// The position page's headline gain: the baht amount and its percent of cost.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ marketValue: 0 }));
vi.mock("@/lib/fetchers/portfolio", async (orig) => ({
  ...(await orig<typeof import("@/lib/fetchers/portfolio")>()),
  useHoldings: () => ({ data: [] }),
  useHoldingSeries: () => ({ data: undefined }),
  useEarmarks: () => ({ data: [] }),
}));
vi.mock("@/lib/fetchers/swr", async (orig) => ({
  ...(await orig<typeof import("@/lib/fetchers/swr")>()),
  useResource: () => ({
    data: {
      marketValue: state.marketValue,
      positions: [{ ticker: "EXAMPLE-FUND-A", units: 10, costBasis: 1000, avgCost: 100 }],
    },
  }),
}));
vi.mock("@/components/history/HistoryList", () => ({ HistoryList: () => null }));

import { PositionScreen } from "@/components/screens/PositionScreen";

/** The unrealised pill for a position that cost ฿1,000. */
function pill(marketValue: number): { down: boolean; text: string | undefined } {
  state.marketValue = marketValue;
  const html = renderToStaticMarkup(
    createElement(PositionScreen, {
      ticker: "EXAMPLE-FUND-A",
      onBack: () => {},
      onRecord: () => {},
    }),
  );
  const [, cls, body] = html.match(/<span class="(delta-pill[^"]*)">(.*?unrealised)/s) ?? [];
  // The text between the tags, collected rather than left over from stripping them.
  const text = body && Array.from(`>${body}`.matchAll(/>([^<>]+)/g), (m) => m[1]).join("");
  return { down: cls?.includes("down") ?? false, text };
}

it("shows the unrealised gain as a percent of cost, signed like the baht amount", () => {
  expect(pill(1100)).toEqual({ down: false, text: "฿100 · +10.0% unrealised" });
  expect(pill(750)).toEqual({ down: true, text: "฿250 · -25.0% unrealised" });
});
