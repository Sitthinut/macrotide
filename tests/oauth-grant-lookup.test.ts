// Every token call looks its grant up, made-up ones included, so the lookup must
// not read whole tables.
import { expect, it, vi } from "vitest";
import { appSqlite } from "@/lib/db/client";
import { grantOwner } from "@/lib/mcp/connected-apps";

it("finds a grant's owner through indexes alone", () => {
  const prepare = vi.spyOn(appSqlite, "prepare");
  expect(grantOwner("made-up")).toBeNull();
  const queries = prepare.mock.calls.map(([sql]) => sql);
  prepare.mockRestore();
  expect(queries).toHaveLength(2);
  for (const sql of queries) {
    const params = Array(sql.split("?").length - 1).fill("x");
    const plan = appSqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
      detail: string;
    }[];
    const steps = plan.map((p) => p.detail).filter((d) => /^(SCAN|SEARCH)/.test(d));
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step).toMatch(/^SEARCH .* USING (COVERING )?INDEX/);
  }
});
