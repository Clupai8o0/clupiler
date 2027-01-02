import { beforeEach, describe, expect, it } from "vitest";
import { dropUnsavedChatState, resetSavedChatState, saveReview } from "../../sessions/data/chatStateStore";
import { moveComposerDraft, resetComposerDrafts } from "../../sessions/model/draftCache";
import { notesHeld, resetHeldNotes, setNotesHeld } from "./heldNotes";
import { addTrayNote, notesSent, removeTrayNote, trayNotes } from "./noteTray";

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

  it("stays on while the chat's saved notes are read again, as when it comes back from another window", () => {
    addTrayNote("chat", page, "first");
    setNotesHeld("chat", true);
    const notes = trayNotes("chat");
    // The tray reads empty for a moment here, until the saved rows are back.
    dropUnsavedChatState("chat");
    expect(trayNotes("chat")).toEqual([]);
    saveReview("chat", JSON.stringify({ notes }));
    expect(trayNotes("chat").map((note) => note.body)).toEqual(["first"]);
    expect(notesHeld("chat")).toBe(true);
  });

  it("ends when the held notes have gone with a message", () => {
    const note = addTrayNote("chat", page, "first")!;
    setNotesHeld("chat", true);
    notesSent("chat", [note.id]);
    expect(notesHeld("chat")).toBe(false);
  });

  it("ends when the held notes went from another window, so a note added after them is not held", () => {
    addTrayNote("chat", page, "first");
    setNotesHeld("chat", true);
    // Another window sent them: the tray is empty, and nothing was deleted here.
    saveReview("chat", undefined);

    addTrayNote("chat", page, "second");
    expect(notesHeld("chat")).toBe(false);
  });

  it("comes back with the held note, when a note was added here while the chat was away", () => {
    addTrayNote("chat", page, "first");
    setNotesHeld("chat", true);
    const first = trayNotes("chat");
    // Another window took the chat over; this one only views it and sees no notes.
    saveReview("chat", undefined);
    addTrayNote("chat", page, "added while viewing");
    expect(notesHeld("chat")).toBe(false);

    saveReview("chat", JSON.stringify({ notes: [...first, ...trayNotes("chat")] }));
    expect(trayNotes("chat")).toHaveLength(2);
    expect(notesHeld("chat")).toBe(true);
  });

  it("does not pass on a hold whose notes are gone when the draft moves", () => {
    addTrayNote("draft", page, "first");
    setNotesHeld("draft", true);
    saveReview("draft", undefined);
    addTrayNote("chat", page, "its own");

    moveComposerDraft("draft", "chat");
    expect(notesHeld("chat")).toBe(false);
    expect(notesHeld("draft")).toBe(false);
  });

  it("keeps holding a note added beside the held ones, until the tray is empty", () => {
    const first = addTrayNote("chat", page, "first")!;
    setNotesHeld("chat", true);
    const second = addTrayNote("chat", page, "second")!;

    removeTrayNote("chat", first.id);
    expect(notesHeld("chat")).toBe(true);
    removeTrayNote("chat", second.id);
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
