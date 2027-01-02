// A chat's review notes are saved in its draft row, beside what is typed.
// They must never cost the person their typed text, and typed text must never cost them a note.
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as ownership from "../owner/chatOwnership";
import { MAX_NOTES, type ReviewNoteWhere } from "../../reviewNotes/model/reviewNotes";
import {
  addTrayNote,
  notesSent,
  setViewedFiles,
  subscribeReview,
  trayNotes,
} from "../../reviewNotes/model/noteTray";
import {
  getComposerDraft,
  moveComposerDraft,
  resetComposerDrafts,
  setComposerDraft,
} from "../model/draftCache";
import {
  dropUnsavedChatState,
  flushChatState,
  refreshSavedChatState,
  resetSavedChatState,
  savedDraftRevision,
  setChatStateBackend,
  typedInThisWindow,
  type ChatStateBackend,
  type SavedDraftRow,
} from "./chatStateStore";
import { MAX_SAVED_MARKS, MAX_SAVED_NOTES, mergeReviews } from "./reviewMerge";
import { MAX_MARKS } from "../../reviewNotes/model/viewedFiles";

/** Chats another window runs; this window only shows them. */
const watched = new Set<string>();
/** Chats this window neither runs nor shows. */
const closed = new Set<string>();
const ownerListeners = new Set<() => void>();
const ownershipChanged = () => [...ownerListeners].forEach((told) => told());

vi.mock("../owner/chatOwnership", async (original) => ({
  ...await original<typeof ownership>(),
  viewsChat: (id: string) => watched.has(id),
  runsChat: (id: string) => !watched.has(id) && !closed.has(id),
  subscribeChatOwnership: (listener: () => void) => {
    ownerListeners.add(listener);
    return () => {
      ownerListeners.delete(listener);
    };
  },
}));

const page: ReviewNoteWhere = { kind: "preview", path: "report.html" };
const fits = () => true;
const note = (id: string, at: number, body = id) => ({ id, where: page, body, at });
const saved = (...notes: ReturnType<typeof note>[]) => JSON.stringify({ notes });
const bodies = (chat: string) => trayNotes(chat).map((each) => each.body).sort();

let rows: Map<string, SavedDraftRow>;

beforeEach(() => {
  watched.clear();
  closed.clear();
  ownerListeners.clear();
  resetComposerDrafts();
  resetSavedChatState();
  rows = new Map();
  const backend: ChatStateBackend = {
    loadAll: async () => ({ runtimes: {}, drafts: Object.fromEntries(rows) }),
    loadOne: async (key) => (rows.has(key) ? { draft: rows.get(key)! } : {}),
    setRuntime: async () => undefined,
    removeRuntime: async () => undefined,
    setDraft: async (key, text, attachmentsJson, stash, review) => {
      rows.set(key, { text, attachmentsJson, stash, review });
    },
    removeDraft: async (key) => {
      rows.delete(key);
    },
    storeAttachment: async (key, name) => `/data/chat-attachments/${key}/${name}`,
  };
  setChatStateBackend(backend);
});

describe("notes and typed text in one row", () => {
  it("keeps what was typed into another window's chat when its notes change after it was closed", async () => {
    watched.add("s1");
    const sent = addTrayNote("s1", page, "rides with the message");
    setComposerDraft("s1", "next");
    watched.delete("s1");
    closed.add("s1");

    notesSent("s1", [sent!.id]);
    await flushChatState();
    expect(typedInThisWindow("s1")).toBe(true);
    expect(rows.has("s1")).toBe(false);

    closed.delete("s1");
    watched.add("s1");
    expect(getComposerDraft("s1")).toBe("next");
    expect(trayNotes("s1")).toEqual([]);
  });

  it("tells a listener when the chat becomes this window's and the owner had notes", async () => {
    rows.set("s1", { text: "", attachmentsJson: "[]", review: saved(note("theirs", 1)) });
    watched.add("s1");
    await refreshSavedChatState("s1");
    const told = vi.fn();
    const stop = subscribeReview("s1", told);
    expect(trayNotes("s1")).toEqual([]);

    watched.delete("s1");
    ownershipChanged();
    expect(told).toHaveBeenCalledTimes(1);
    expect(bodies("s1")).toEqual(["theirs"]);

    stop();
    expect(ownerListeners.size).toBe(0);
  });

  it("tells a listener of the owner's notes at once when something was typed here, and reading them writes nothing", async () => {
    rows.set("s1", { text: "", attachmentsJson: "[]", review: saved(note("theirs", 1)) });
    await refreshSavedChatState("s1");
    watched.add("s1");
    setComposerDraft("s1", "hello");
    const seen: string[][] = [];
    subscribeReview("s1", () => seen.push(bodies("s1")));

    watched.delete("s1");
    ownershipChanged();
    expect(seen).toEqual([["theirs"]]);
    // The takeover may still drop what this window held of the saved row:
    // what was typed here must not have moved into it by being looked at.
    expect(typedInThisWindow("s1")).toBe(true);
    expect(getComposerDraft("s1")).toBe("hello");
  });

  it("keeps what a listener wrote in answer to a move", async () => {
    addTrayNote("s1", page, "from the first chat");
    addTrayNote("s2", page, "from the second chat");
    let once = true;
    subscribeReview("s2", () => {
      if (once) {
        once = false;
        setComposerDraft("s2", "typed in answer");
      }
    });
    moveComposerDraft("s1", "s2");
    await flushChatState();
    expect(rows.get("s2")?.text).toBe("typed in answer");
    expect(rows.has("s1")).toBe(false);
  });

  it("leaves the saved text of a chat that is closed here alone when only notes move onto it", async () => {
    rows.set("s2", { text: "saved words", attachmentsJson: "[]" });
    await refreshSavedChatState("s2");
    closed.add("s2");
    watched.add("s1");
    addTrayNote("s1", page, "made while looking");

    moveComposerDraft("s1", "s2");
    expect(getComposerDraft("s2")).toBe("saved words");
    expect(bodies("s2")).toEqual(["made while looking"]);

    // Another window changes that text before the chat is opened here again:
    // no copy of the old text was kept here to come back as typed.
    rows.set("s2", { text: "saved words, longer", attachmentsJson: "[]" });
    closed.delete("s2");
    dropUnsavedChatState("s2");
    await refreshSavedChatState("s2");
    expect(getComposerDraft("s2")).toBe("saved words, longer");
    expect(bodies("s2")).toEqual(["made while looking"]);
  });

  it("still shows the saved text of a chat that was closed here with a note made while looking", async () => {
    rows.set("s1", { text: "theirs", attachmentsJson: "[]" });
    await refreshSavedChatState("s1");
    watched.add("s1");
    addTrayNote("s1", page, "made while looking");
    watched.delete("s1");
    closed.add("s1");

    expect(getComposerDraft("s1")).toBe("theirs");
    expect(bodies("s1")).toEqual(["made while looking"]);
    // Notes alone are still not text to move.
    moveComposerDraft("s1", "s3");
    expect(getComposerDraft("s3")).toBeUndefined();
    expect(bodies("s3")).toEqual(["made while looking"]);
    expect(getComposerDraft("s1")).toBe("theirs");
  });

  it("keeps the saved notes of a chat closed here when text is written to it late", async () => {
    rows.set("s1", { text: "theirs", attachmentsJson: "[]", review: saved(note("n1", 1)) });
    await refreshSavedChatState("s1");
    watched.add("s1");
    addTrayNote("s1", page, "made while looking");
    watched.delete("s1");
    closed.add("s1");

    // A message given back after the chat was closed lands in its box.
    setComposerDraft("s1", `${getComposerDraft("s1")} and a returned message`);
    await flushChatState();
    closed.delete("s1");
    expect(getComposerDraft("s1")).toBe("theirs and a returned message");
    expect(bodies("s1")).toEqual(["made while looking", "n1"]);
  });

  it("does not count a note as typing when a listener ticks a file in answer", () => {
    setComposerDraft("s1", "typed");
    const before = savedDraftRevision("s1");
    let once = true;
    subscribeReview("s1", () => {
      if (once) {
        once = false;
        setViewedFiles("s1", { "a.ts": "1abc" });
      }
    });
    addTrayNote("s1", page, "a note");
    expect(savedDraftRevision("s1")).toBe(before);
  });

  it("counts typing done by a listener as typing", () => {
    setComposerDraft("s1", "typed");
    const before = savedDraftRevision("s1");
    let once = true;
    subscribeReview("s1", () => {
      if (once) {
        once = false;
        setComposerDraft("s1", "typed more");
      }
    });
    addTrayNote("s1", page, "a note");
    expect(savedDraftRevision("s1")).not.toBe(before);
  });

  it("does not count a new note as typing", () => {
    setComposerDraft("s1", "typed");
    const before = savedDraftRevision("s1");
    addTrayNote("s1", page, "a note");
    expect(savedDraftRevision("s1")).toBe(before);

    setComposerDraft("s1", "typed more");
    expect(savedDraftRevision("s1")).not.toBe(before);
  });

  it("moves notes alone without touching what is typed in the other chat", async () => {
    addTrayNote("s1", page, "from the first chat");
    setComposerDraft("s2", "typed in the second");
    moveComposerDraft("s1", "s2");
    await flushChatState();
    expect(getComposerDraft("s2")).toBe("typed in the second");
    expect(bodies("s2")).toEqual(["from the first chat"]);
    expect(rows.has("s1")).toBe(false);
    expect(rows.get("s2")?.text).toBe("typed in the second");
  });

  it("moves typed text over the other chat's text, as before, and keeps both chats' notes", async () => {
    setComposerDraft("s1", "moving");
    addTrayNote("s1", page, "first");
    setComposerDraft("s2", "replaced");
    addTrayNote("s2", page, "second");
    moveComposerDraft("s1", "s2");
    await flushChatState();
    expect(getComposerDraft("s2")).toBe("moving");
    expect(bodies("s2")).toEqual(["first", "second"]);
  });
});

describe("a chat another window runs", () => {
  it("keeps notes made here in this window, and writes nothing", async () => {
    rows.set("s1", { text: "theirs", attachmentsJson: "[]", review: saved(note("n1", 1, "owner's")) });
    await refreshSavedChatState("s1");
    watched.add("s1");

    addTrayNote("s1", page, "made here");
    await flushChatState();
    expect(bodies("s1")).toEqual(["made here"]);
    expect(typedInThisWindow("s1")).toBe(true);
    expect(rows.get("s1")?.review).toBe(saved(note("n1", 1, "owner's")));
  });

  it("joins the notes made here with the owner's once the chat is this window's", async () => {
    rows.set("s1", { text: "theirs", attachmentsJson: "[]", review: saved(note("n1", 1, "owner's")) });
    await refreshSavedChatState("s1");
    watched.add("s1");
    addTrayNote("s1", page, "made here");

    watched.delete("s1");
    expect(bodies("s1")).toEqual(["made here", "owner's"]);
    // Looking at the notes saves nothing; the composer's read of the text does.
    await flushChatState();
    expect(rows.get("s1")!.review).toBe(saved(note("n1", 1, "owner's")));
    expect(getComposerDraft("s1")).toBe("theirs");
    await flushChatState();
    expect(JSON.parse(rows.get("s1")!.review!).notes).toHaveLength(2);
  });

  it("does not call a listener from inside a read", async () => {
    rows.set("s1", { text: "", attachmentsJson: "[]", review: saved(note("n1", 1)) });
    await refreshSavedChatState("s1");
    watched.add("s1");
    addTrayNote("s1", page, "made here");
    const told = vi.fn();
    const stop = subscribeReview("s1", told);

    watched.delete("s1");
    // The composer's read saves what was made here: the one read that writes.
    getComposerDraft("s1");
    expect(told).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(told).toHaveBeenCalledOnce();
    stop();
  });
});

describe("joining two saved trays", () => {
  it("has the same note limit as the tray", () => {
    expect(MAX_SAVED_NOTES).toBe(MAX_NOTES);
  });

  it("keeps both windows' ticks on one file, the newest four, mine last", () => {
    const ticks = (viewed: Record<string, string>) => JSON.stringify({ viewed });
    const joined = (mine: Record<string, string>, theirs: Record<string, string>) =>
      JSON.parse(mergeReviews(ticks(mine), ticks(theirs), fits)!).viewed;
    expect(joined({ "a.ts": "F1" }, { "a.ts": "F2", "b.ts": "G1" })).toEqual({ "a.ts": "F2 F1", "b.ts": "G1" });
    expect(joined({ "a.ts": "F1 F2" }, { "a.ts": "F2 F3" })).toEqual({ "a.ts": "F3 F1 F2" });
    expect(joined({ "a.ts": "M1 M2 M3" }, { "a.ts": "T1 T2 T3" })).toEqual({ "a.ts": "T3 M1 M2 M3" });
    expect(MAX_SAVED_MARKS).toBe(MAX_MARKS);
  });

  it("is the other one when one is missing or both are the same", () => {
    const one = saved(note("a", 1));
    expect(mergeReviews(one, undefined, fits)).toBe(one);
    expect(mergeReviews(undefined, one, fits)).toBe(one);
    expect(mergeReviews(one, one, fits)).toBe(one);
    expect(mergeReviews(undefined, undefined, fits)).toBeUndefined();
  });

  it("keeps one note per id, mine where both have it, oldest first", () => {
    const mine = saved(note("b", 2, "mine"), note("c", 3));
    const theirs = saved(note("a", 1), note("b", 2, "theirs"));
    expect(JSON.parse(mergeReviews(mine, theirs, fits)!).notes).toEqual([
      note("a", 1), note("b", 2, "mine"), note("c", 3),
    ]);
  });

  it("joins viewed ticks, mine last where both ticked a file", () => {
    const mine = JSON.stringify({ viewed: { "a.ts": "new", "b.ts": "1" } });
    const theirs = JSON.stringify({ viewed: { "a.ts": "old", "c.ts": "2" } });
    expect(JSON.parse(mergeReviews(mine, theirs, fits)!)).toEqual({
      viewed: { "a.ts": "old new", "b.ts": "1", "c.ts": "2" },
    });
  });

  it("drops the oldest notes past the limit, and more of them until the text fits", () => {
    const many = (from: number) =>
      saved(...Array.from({ length: MAX_SAVED_NOTES }, (_, index) => note(`n${from + index}`, from + index)));
    const joined = JSON.parse(mergeReviews(many(MAX_SAVED_NOTES), many(0), fits)!).notes;
    expect(joined).toHaveLength(MAX_SAVED_NOTES);
    expect(joined[0].id).toBe(`n${MAX_SAVED_NOTES}`);

    const small = JSON.parse(mergeReviews(saved(note("b", 2)), saved(note("a", 1)), (text) => text.length < 90)!);
    expect(small.notes).toEqual([note("b", 2)]);
  });

  it("keeps mine when the other cannot be read", () => {
    const mine = saved(note("a", 1));
    expect(JSON.parse(mergeReviews(mine, "{not json", fits)!).notes).toEqual([note("a", 1)]);
  });
});
