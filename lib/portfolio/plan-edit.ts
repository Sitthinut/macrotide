import { planHeading } from "./plan-parser";

export interface PlanEditProposal {
  section: string;
  add: string | null;
  rm: string | null;
}

/**
 * Apply a plan-edit proposal to a markdown plan. Pure function — no I/O.
 *
 * If the named section exists, the addition is inserted at the end of that
 * section. Otherwise a new section is appended to the end of the plan.
 * Removals are deferred (the current proposal flow only ever produces
 * additions); leaving the input untouched is safer than guessing what to delete.
 */
export function applyPlanEdit(markdown: string, proposal: PlanEditProposal): string {
  if (!proposal.add) return markdown;
  const sectionHeader = `## ${proposal.section}`;
  const escaped = sectionHeader.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (markdown.includes(sectionHeader)) {
    // A function, since a replacement string would expand `$&` and the like in the text.
    return markdown.replace(
      new RegExp(`${escaped}[\\s\\S]*?(?=\\n##|$)`),
      (existing) => `${existing}${proposal.add}\n`,
    );
  }
  return `${markdown.trimEnd()}\n\n${sectionHeader}\n${proposal.add}\n`;
}

// ── Line-level edits for connected apps (edit_plan / remove_from_plan) ──
// A section is a `## Heading` line and the lines under it, up to the next
// `#`/`##` heading. Matching is exact on the heading text and on a line's text
// once its list bullet is stripped, so an edit never lands somewhere unexpected.

/** Thrown when a section or line isn't in the plan; the message names what is. */
export class PlanEditError extends Error {}

interface PlanSection {
  heading: string;
  /** Index of the heading line. */
  start: number;
  /** Index just past the section's last line. */
  end: number;
}

function sectionsOf(lines: string[]): PlanSection[] {
  const out: PlanSection[] = [];
  for (let i = 0; i < lines.length; i++) {
    const heading = planHeading(lines[i]);
    if (heading) {
      const last = out[out.length - 1];
      if (last && last.end === -1) last.end = i;
      out.push({ heading, start: i, end: -1 });
    } else if (/^#\s/.test(lines[i])) {
      const last = out[out.length - 1];
      if (last && last.end === -1) last.end = i;
    }
  }
  const last = out[out.length - 1];
  if (last && last.end === -1) last.end = lines.length;
  return out;
}

const bulletless = (line: string) => line.replace(/^\s*[-*]\s+/, "").trim();

function findSection(lines: string[], section: string): PlanSection {
  const sections = sectionsOf(lines);
  const want = section.trim().toLowerCase();
  const found = sections.find((s) => s.heading.trim().toLowerCase() === want);
  if (found) return found;
  const names = sections.map((s) => `"${s.heading}"`).join(", ") || "none";
  throw new PlanEditError(`The plan has no "${section}" section. Its sections are: ${names}.`);
}

function findLine(lines: string[], sec: PlanSection, line: string): number {
  const want = bulletless(line);
  const hits: number[] = [];
  for (let i = sec.start + 1; i < sec.end; i++) {
    // Subheadings are structure, not lines an app may rewrite or remove.
    if (/^\s*#/.test(lines[i])) continue;
    if (lines[i].trim() && bulletless(lines[i]) === want) hits.push(i);
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    throw new PlanEditError(
      `"${line}" appears ${hits.length} times in "${sec.heading}", so it's unclear which one to change.`,
    );
  }
  const existing = lines
    .slice(sec.start + 1, sec.end)
    .filter((l) => l.trim() && !/^\s*#/.test(l))
    .map((l) => `"${bulletless(l)}"`);
  throw new PlanEditError(
    `"${sec.heading}" has no line "${line}". Its lines are: ${existing.join(", ") || "none"}. Pass one exactly as read_plan shows it.`,
  );
}

/** Replace one line of a section, keeping its bullet and indentation. */
export function replacePlanLine(
  markdown: string,
  section: string,
  line: string,
  newLine: string,
): string {
  const lines = markdown.split("\n");
  const sec = findSection(lines, section);
  const i = findLine(lines, sec, line);
  const prefix = lines[i].match(/^\s*(?:[-*]\s+)?/)?.[0] ?? "";
  lines[i] = `${prefix}${bulletless(newLine)}`;
  return lines.join("\n");
}

/** Remove one line of a section. */
export function removePlanLine(markdown: string, section: string, line: string): string {
  const lines = markdown.split("\n");
  const sec = findSection(lines, section);
  lines.splice(findLine(lines, sec, line), 1);
  return lines.join("\n");
}

/** The non-blank lines under a section heading. */
export function planSectionLines(markdown: string, section: string): string[] {
  const lines = markdown.split("\n");
  const sec = findSection(lines, section);
  return lines.slice(sec.start + 1, sec.end).filter((l) => l.trim());
}

/** Remove a whole section, heading included, and the blank lines it leaves. */
export function removePlanSection(markdown: string, section: string): string {
  const lines = markdown.split("\n");
  const sec = findSection(lines, section);
  lines.splice(sec.start, sec.end - sec.start);
  const out = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out ? `${out}\n` : "";
}
