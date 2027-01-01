import path from "node:path";

/** The only folder these scripts touch. `verify:dev` in package.json opens the same two files. */
export const VERIFY_DIR = path.join(process.cwd(), "data", "verify");

// Set here, whatever the shell has, so a forgotten variable can't open the real databases.
// Import this before anything that opens one: opening migrates it.
process.env.DB_PATH = path.join(VERIFY_DIR, "app.db");
process.env.MARKET_DB_PATH = path.join(VERIFY_DIR, "market.db");
