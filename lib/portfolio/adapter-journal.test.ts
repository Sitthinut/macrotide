import { describe, expect, it } from "vitest";
import type { JournalEntry } from "@/lib/db/queries/journal";
import { adaptJournal } from "./adapter";

const entry = (over: Partial<JournalEntry>): JournalEntry =>
  ({
    id: 1,
    kind: "note",
    title: "Title",
    body: "Body",
    url: null,
    source: "connected_app",
    tags: null,
    pinned: false,
    createdAt: new Date().toISOString(),
    archivedAt: null,
    ...over,
  }) as JournalEntry;

describe("adaptJournal", () => {
  it("lists saved articles with the other notes, in the order given", () => {
    const { notes } = adaptJournal([
      entry({ id: 3, kind: "decision" }),
      entry({ id: 2, kind: "reading", url: "https://example.com/a" }),
      entry({ id: 1 }),
    ]);
    expect(notes.map((n) => [n.id, n.url])).toEqual([
      ["j3", null],
      ["j2", "https://example.com/a"],
      ["j1", null],
    ]);
  });

  it("keeps the link on any kind of entry", () => {
    const { notes } = adaptJournal([entry({ kind: "decision", url: "http://example.com" })]);
    expect(notes[0].url).toBe("http://example.com");
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "#",
    "not a link",
    "",
  ])("drops a link that isn't a web address: %s", (url) => {
    expect(adaptJournal([entry({ kind: "reading", url })]).notes[0].url).toBeNull();
  });
});
