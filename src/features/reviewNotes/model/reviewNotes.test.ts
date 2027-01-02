import { describe, expect, it } from "vitest";
import {
  MAX_NOTE_CHARS,
  MAX_NOTES,
  addNote,
  editNote,
  formatReviewNotes,
  messageWithNotes,
  noteLocation,
  planLineOf,
  removeNote,
  sanitizeReviewNotes,
  type ReviewNote,
  type ReviewNoteWhere,
} from "./reviewNotes";

const diffLine: ReviewNoteWhere = {
  kind: "diff", path: "src/auth.ts", line: 42, side: "add", quote: "const token = readCookie();",
};
const deleted: ReviewNoteWhere = {
  kind: "diff", path: "src/old.ts", line: 7, side: "del", quote: "return null;",
};
const plan: ReviewNoteWhere = {
  kind: "plan", title: "Ship the tray", line: 12, quote: "Migrate the table",
};
const picture: ReviewNoteWhere = {
  kind: "image", path: "shots/home.png", point: { x: 0.4, y: 0.625 },
};
const page: ReviewNoteWhere = { kind: "preview", path: "report.html" };

function note(id: string, where: ReviewNoteWhere, body: string, at = 1): ReviewNote {
  return { id, where, body, at };
}

describe("the notes tray", () => {
  it("adds a trimmed note at the end and leaves the list it was given alone", () => {
    const first = addNote([], diffLine, "  Handle a missing cookie. \r\n", { id: "a", at: 5 });
    expect(first).toEqual([note("a", diffLine, "Handle a missing cookie.", 5)]);
    const second = addNote(first, plan, "Do this last.", { id: "b", at: 6 });
    expect(second.map((item) => item.id)).toEqual(["a", "b"]);
    expect(first).toHaveLength(1);
  });

  it("adds nothing for an empty note, and nothing past the limit", () => {
    const empty: ReviewNote[] = [];
    expect(addNote(empty, diffLine, "  \n ", { id: "a", at: 1 })).toBe(empty);
    const full = Array.from({ length: MAX_NOTES }, (_, index) => note(`n${index}`, page, "x"));
    expect(addNote(full, page, "one more", { id: "z", at: 2 })).toBe(full);
  });

  it("cuts a very long note to the limit", () => {
    const [long] = addNote([], page, "x".repeat(MAX_NOTE_CHARS + 50), { id: "a", at: 1 });
    expect(long.body).toHaveLength(MAX_NOTE_CHARS);
  });

  it("edits a note in place; an emptied note is removed", () => {
    const notes = [note("a", diffLine, "one"), note("b", plan, "two")];
    expect(editNote(notes, "b", " changed ")).toEqual([notes[0], note("b", plan, "changed")]);
    expect(editNote(notes, "a", " ")).toEqual([notes[1]]);
    expect(editNote(notes, "missing", "x")).toBe(notes);
  });

  it("removes one note by id", () => {
    const notes = [note("a", diffLine, "one"), note("b", plan, "two")];
    expect(removeNote(notes, "a")).toEqual([notes[1]]);
    expect(removeNote(notes, "missing")).toBe(notes);
  });
});

describe("where a note points", () => {
  it("names the file and line, or the plan, picture or page", () => {
    expect(noteLocation(diffLine)).toBe("`src/auth.ts:42`");
    expect(noteLocation(deleted)).toBe("`src/old.ts:7` (deleted line)");
    expect(noteLocation({ ...diffLine, line: null })).toBe("`src/auth.ts`");
    expect(noteLocation(plan)).toBe("Plan \"Ship the tray\", line 12");
    expect(noteLocation({ ...plan, line: null })).toBe("Plan \"Ship the tray\"");
    expect(noteLocation(picture)).toBe("Picture `shots/home.png`, 40% across, 63% down");
    expect(noteLocation({ ...picture, point: null })).toBe("Picture `shots/home.png`");
    expect(noteLocation(page)).toBe("Preview `report.html`");
  });

  it("keeps a backtick in a path from closing the code span", () => {
    // A backslash does not escape a backtick in a code span; a longer fence does.
    expect(noteLocation({ ...diffLine, path: "a`b.ts" })).toBe("``a`b.ts:42``");
    expect(noteLocation({ ...diffLine, path: "a``b.ts" })).toBe("```a``b.ts:42```");
    expect(noteLocation({ ...picture, path: "a`", point: null })).toBe("Picture `` a` ``");
    // Markdown trims one space from each end of a span that has both.
    expect(noteLocation({ ...page, path: " a b " })).toBe("Preview `  a b  `");
  });

  it("names a file whatever its path holds", () => {
    const runs = "`a".repeat(150_000);
    expect(noteLocation({ ...page, path: runs })).toBe("Preview `` " + runs + " ``");
  });
});

describe("the one message", () => {
  it("is empty for no notes", () => {
    expect(formatReviewNotes([])).toBe("");
  });

  it("lists every note with its place, the quoted line and the note", () => {
    const text = formatReviewNotes([
      note("a", diffLine, "Handle a missing cookie."),
      note("b", deleted, "Why was this removed?\nIt guarded the empty case."),
      note("c", plan, "Do this last."),
      note("d", picture, "The label is clipped."),
      note("e", { ...page, quote: "Blocked: https://cdn.example/x.js" }, "Inline it."),
      note("f", page, "Too wide on a phone."),
    ]);
    expect(text).toBe([
      "Review notes (6):",
      "",
      "1. `src/auth.ts:42`",
      "   > +const token = readCookie();",
      "",
      "   Handle a missing cookie.",
      "",
      "2. `src/old.ts:7` (deleted line)",
      "   > -return null;",
      "",
      "   Why was this removed?",
      "   It guarded the empty case.",
      "",
      "3. Plan \"Ship the tray\", line 12",
      "   > Migrate the table",
      "",
      "   Do this last.",
      "",
      "4. Picture `shots/home.png`, 40% across, 63% down",
      "   The label is clipped.",
      "",
      "5. Preview `report.html`",
      "   > Blocked: https://cdn.example/x.js",
      "",
      "   Inline it.",
      "",
      "6. Preview `report.html`",
      "   Too wide on a phone.",
    ].join("\n"));
  });

  it("marks an unchanged diff line with a space and quotes every line of a longer quote", () => {
    const context: ReviewNoteWhere = { ...diffLine, side: "context", quote: "if (ok) {" };
    expect(formatReviewNotes([note("a", context, "x")])).toContain("   >  if (ok) {");
    const two: ReviewNoteWhere = { ...plan, quote: "First line\nSecond line" };
    expect(formatReviewNotes([note("a", two, "x")])).toContain("   > First line\n   > Second line\n\n   x");
  });

  it("keeps every line of a note inside its own list item, however wide the number", () => {
    const many = Array.from({ length: 100 }, (_, index) =>
      note(`n${index}`, { ...page, quote: "q" }, "first\n\n# not app text"),
    );
    const text = formatReviewNotes(many);
    expect(text).toContain("9. Preview `report.html`\n   > q\n\n   first\n\n   # not app text");
    expect(text).toContain("10. Preview `report.html`\n    > q\n\n    first\n\n    # not app text");
    expect(text).toContain("100. Preview `report.html`\n     > q\n\n     first\n\n     # not app text");
  });

  it("goes after what the person typed, or alone", () => {
    const notes = [note("a", page, "Too wide.")];
    const block = formatReviewNotes(notes);
    expect(messageWithNotes("  Please fix these.  ", notes)).toBe(`Please fix these.\n\n${block}`);
    expect(messageWithNotes("   ", notes)).toBe(block);
    expect(messageWithNotes("Just this.", [])).toBe("Just this.");
  });
});

describe("notes read back from disk", () => {
  it("keeps well-formed notes and drops the rest", () => {
    const good = [note("a", diffLine, "one", 3), note("b", picture, "two", 4)];
    expect(sanitizeReviewNotes([
      ...good,
      null,
      "text",
      { id: "c", where: { kind: "diff", path: 3 }, body: "x", at: 1 },
      { id: "d", where: { kind: "unknown" }, body: "x", at: 1 },
      { id: "", where: page, body: "x", at: 1 },
      { id: "e", where: page, body: "   ", at: 1 },
      { id: "a", where: page, body: "same id again", at: 9 },
      { id: "f", where: { kind: "image", path: "a.png", point: { x: 2, y: -1 } }, body: "x", at: 1 },
    ])).toEqual([
      ...good,
      note("f", { kind: "image", path: "a.png", point: null }, "x", 1),
    ]);
    expect(sanitizeReviewNotes(undefined)).toEqual([]);
    expect(sanitizeReviewNotes({ notes: [] })).toEqual([]);
  });

  it("drops a note whose place is too long to be a path, and trims an overlong quote", () => {
    const long = "a/".repeat(3_000);
    const quoted = { ...diffLine, quote: "q".repeat(MAX_NOTE_CHARS + 50) };
    const kept = sanitizeReviewNotes([
      { id: "a", where: { ...page, path: long }, body: "x", at: 1 },
      { id: "b", where: { ...plan, title: long }, body: "x", at: 1 },
      { id: "c", where: quoted, body: "x", at: 1 },
    ]);
    expect(kept.map((saved) => saved.id)).toEqual(["c"]);
    expect(kept[0].where).toMatchObject({ quote: "q".repeat(MAX_NOTE_CHARS) });
  });

  it("keeps at most the limit", () => {
    const many = Array.from({ length: MAX_NOTES + 5 }, (_, index) => note(`n${index}`, page, "x"));
    expect(sanitizeReviewNotes(many)).toHaveLength(MAX_NOTES);
  });
});

describe("the plan line for selected text", () => {
  it("gives no line, rather than failing, for a plan nested too deep to walk", () => {
    expect(planLineOf("> ".repeat(3_000) + "selected", "selected")).toBeNull();
    expect(planLineOf("> ".repeat(6_000) + "selected", "selected")).toBeNull();
  });

  const markdown = ["# Ship the tray", "", "1. Build the **tray**", "2. Migrate the table", "", "Done when it sends."].join("\n");

  it("finds the source line where the selection starts", () => {
    expect(planLineOf(markdown, "Migrate the table")).toBe(4);
    expect(planLineOf(markdown, "Done when")).toBe(6);
  });

  it("finds formatted text whose marks the selection does not carry", () => {
    expect(planLineOf(markdown, "Build the tray")).toBe(3);
    expect(planLineOf(markdown, "Ship the tray")).toBe(1);
  });

  it("uses the first line of a selection that spans lines", () => {
    expect(planLineOf(markdown, "Migrate the table\n\nDone when it sends.")).toBe(4);
  });

  it("has no line for text the plan does not hold, or for nothing", () => {
    expect(planLineOf(markdown, "not in the plan")).toBeNull();
    expect(planLineOf(markdown, "  ")).toBeNull();
  });
});
