import { beforeEach, describe, expect, it } from "vitest";
import { resetSavedChatState } from "../../sessions/data/chatStateStore";
import { moveComposerDraft, resetComposerDrafts } from "../../sessions/model/draftCache";
import { notesHeld, resetHeldNotes, setNotesHeld } from "./heldNotes";
import { addTrayNote, removeTrayNote, trayNotes } from "./noteTray";

const page = { kind: "preview", path: "a.html" } as const;

beforeEach(() => {
  resetHeldNotes();
  resetSavedChatState();
  resetComposerDrafts();
});

describe("holding a chat's notes back", () => {
  it("ends when the held notes are all gone, so the next note is not held", () => {
    const note = addTrayNote("chat", page, "first")!;
    setNotesHeld("chat", true);
    expect(notesHeld("chat")).toBe(true);

    removeTrayNote("chat", note.id);
    expect(notesHeld("chat")).toBe(false);
    addTrayNote("chat", page, "second");
    expect(notesHeld("chat")).toBe(false);
  });

  it("holds nothing for an empty tray", () => {
    setNotesHeld("chat", true);
    expect(notesHeld("chat")).toBe(false);
  });

  it("follows the notes when the draft moves to another chat", () => {
    addTrayNote("draft", page, "first");
    setNotesHeld("draft", true);

    moveComposerDraft("draft", "chat");
    expect(trayNotes("chat").map((note) => note.body)).toEqual(["first"]);
    expect(notesHeld("chat")).toBe(true);
    expect(notesHeld("draft")).toBe(false);
  });
});
