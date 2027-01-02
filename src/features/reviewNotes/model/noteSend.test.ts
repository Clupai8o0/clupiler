import { describe, expect, it } from "vitest";
import { formatReviewNotes, type ReviewNote } from "./reviewNotes";
import { isCommandText, textInBox, withNotes } from "./noteSend";

const note = (id: string, body: string): ReviewNote => ({
  id,
  where: { kind: "preview", path: "a.html" },
  body,
  at: 1,
});
const notes = [note("1", "first"), note("2", "second")];

describe("withNotes", () => {
  it("adds the notes under the typed text and says which went", () => {
    expect(withNotes("Please fix", notes, false)).toEqual({
      text: `Please fix\n\n${formatReviewNotes(notes)}`,
      ids: ["1", "2"],
    });
  });

  it("sends the notes alone when nothing is typed", () => {
    expect(withNotes("  ", notes, false).text).toBe(formatReviewNotes(notes));
  });

  it("leaves the text exactly as typed when notes are held or there are none", () => {
    expect(withNotes(" hi ", notes, true)).toEqual({ text: " hi ", ids: [] });
    expect(withNotes(" hi ", [], false)).toEqual({ text: " hi ", ids: [] });
  });

  it("keeps notes away from slash and shell commands", () => {
    for (const text of ["/review", "/compact now", " /skill:name arg", "!ls -la"]) {
      expect(isCommandText(text)).toBe(true);
      expect(withNotes(text, notes, false)).toEqual({ text, ids: [] });
    }
    for (const text of ["/Users/me/a.ts is wrong", "fix this!", "a / b", "! careful"]) {
      expect(isCommandText(text)).toBe(false);
    }
  });
});

describe("textInBox", () => {
  it("appends the notes after the typed text with a blank line", () => {
    expect(textInBox("Typed\n", notes)).toBe(`Typed\n\n${formatReviewNotes(notes)}`);
    expect(textInBox(" ", notes)).toBe(formatReviewNotes(notes));
  });
});
