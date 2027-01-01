// Prints what a connected agent reads from the sample database, to compare with the screens.
import { existsSync } from "node:fs";
import "./paths";

type ReadTool = {
  execute: (input: object, options: object) => Promise<unknown>;
  toModelOutput: (arg: { output: unknown }) => { value: string };
};

async function main() {
  if (!existsSync(process.env.DB_PATH ?? "")) throw new Error("Run npm run verify:data first.");
  const { appDb, appSqlite, marketDb, marketSqlite } = await import("@/lib/db/client");
  const { runWithDbContext } = await import("@/lib/db/context");
  const { listBuckets } = await import("@/lib/db/queries/buckets");
  const { createAdvisorTools } = await import("@/lib/advisor/tools");

  const ctx = { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner" };
  const tools = createAdvisorTools({ userId: null }) as unknown as Record<string, ReadTool>;
  const range = process.argv[2] ?? "1y";
  await runWithDbContext({ ...ctx, userId: null }, async () => {
    const show = async (name: string, input: object) => {
      const output = await tools[name].execute(input, {});
      console.log(
        `\n=== ${name} ${JSON.stringify(input)}\n${tools[name].toModelOutput({ output }).value}`,
      );
    };
    await show("read_portfolio", {});
    await show("read_performance", { range });
    for (const { name } of listBuckets())
      await show("read_performance", { range, portfolio: name });
  });
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
