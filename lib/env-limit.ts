/**
 * A limit set by an environment variable: a number of 0 or more, where 0 turns the
 * limit off. Unset, blank or anything else gives the default, so a typo never
 * removes a limit.
 */
export function envLimit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
