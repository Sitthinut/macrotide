// Runs once when the server process starts, before it takes requests.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV !== "production") return;
  const { openAccessProblem } = await import("./lib/auth/open-access");
  const problem = openAccessProblem();
  if (problem) throw new Error(problem);
  const { startAccessLog } = await import("./lib/access-log");
  startAccessLog();
}
