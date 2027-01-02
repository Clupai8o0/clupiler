import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushChatState,
  loadSavedChatState,
  refreshSavedChatState,
  resetSavedChatState,
  setChatStateBackend,
  type ChatStateBackend,
  type SavedDraftRow,
} from "../../sessions/data/chatStateStore";
import {
  getComposerDraft,
  getComposerStash,
  moveComposerDraft,
  resetComposerDrafts,
  setComposerDraft,
  setComposerStash,
} from "../../sessions/model/draftCache";
import {
  addTrayNote,
  editTrayNote,
  notesSent,
  removeTrayNote,
  setViewedFiles,
  subscribeReview,
  trayNotes,
  viewedFiles,
} from "./noteTray";
import type { ReviewNoteWhere } from "./reviewNotes";

function database(rows: Record<string, SavedDraftRow> = {}) {
  const drafts = new Map(Object.entries(rows));
  const backend: ChatStateBackend = {
    loadAll: async () => ({ runtimes: {}, drafts: Object.fromEntries(drafts) }),
    loadOne: async (key) => (drafts.has(key) ? { draft: drafts.get(key)! } : {}),
    setRuntime: async () => undefined,
    removeRuntime: async () => undefined,
    setDraft: async (key, text, attachmentsJson, stash, review) => {
      drafts.set(key, { text, attachmentsJson, stash, review });
    },
    removeDraft: async (key) => {
      drafts.delete(key);
    },
    storeAttachment: async (key, name) => `/data/chat-attachments/${key}/${name}`,
  };
  return { backend, drafts };
}

/** What a restart does: memory gone, the database read again. */
async function restart(db: ReturnType<typeof database>) {
  await flushChatState();
  resetComposerDrafts();
  resetSavedChatState();
  setChatStateBackend(db.backend);
  await loadSavedChatState();
}

const line: ReviewNoteWhere = {
  kind: "diff",
  path: "src/auth.ts",
  line: 42,
  side: "add",
  quote: "const token = readCookie();",
};
const page: ReviewNoteWhere = { kind: "preview", path: "report.html" };

let db: ReturnType<typeof database>;

beforeEach(() => {
  resetComposerDrafts();
  resetSavedChatState();
  db = database();
  setChatStateBackend(db.backend);
});

describe("a chat's notes tray", () => {
  it("is empty for a chat with no notes, and hands back the same list while nothing changes", () => {
    expect(trayNotes("s1")).toEqual([]);
    addTrayNote("s1", line, "Handle a missing cookie.");
    expect(trayNotes("s1")).toBe(trayNotes("s1"));
    expect(trayNotes("s2")).toEqual([]);
  });

  it("keeps notes in the order they were made, each with its own id", () => {
    const made = Array.from({ length: 50 }, (_, index) => addTrayNote("s1", page, `note ${index}`));
    expect(new Set(made.map((note) => note?.id)).size).toBe(50);
    expect(trayNotes("s1").map((note) => note.body)).toEqual(made.map((note) => note?.body));
    expect(trayNotes("s1")[0]).toMatchObject({ where: page, body: "note 0" });
  });

  it("does not add an empty note", () => {
    expect(addTrayNote("s1", line, "   ")).toBeUndefined();
    expect(trayNotes("s1")).toEqual([]);
  });

  it("edits a note, and removes it when the new text is empty", () => {
    const first = addTrayNote("s1", line, "one")!;
    const second = addTrayNote("s1", page, "two")!;
    editTrayNote("s1", first.id, "one, reworded");
    expect(trayNotes("s1").map((note) => note.body)).toEqual(["one, reworded", "two"]);
    editTrayNote("s1", first.id, "  ");
    expect(trayNotes("s1").map((note) => note.id)).toEqual([second.id]);
    removeTrayNote("s1", second.id);
    expect(trayNotes("s1")).toEqual([]);
  });

  it("says so when an edit or a tick would make the tray too large to save, and leaves it as it was", () => {
    const first = addTrayNote("s1", page, "short")!;
    const long = "\u5b57".repeat(8_000);
    let added = 0;
    while (added < 200 && addTrayNote("s1", page, long)) {
      added += 1;
    }
    expect(added).toBeGreaterThan(10);
    expect(added).toBeLessThan(199);

    expect(editTrayNote("s1", first.id, long)).toBe(false);
    expect(trayNotes("s1")[0].body).toBe("short");
    const ticks = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`src/${"d".repeat(40)}/${i}.ts`, "1abcdefg"]));
    expect(setViewedFiles("s1", ticks)).toBe(false);
    expect(viewedFiles("s1")).toEqual({});

    expect(editTrayNote("s1", first.id, "short, reworded")).toBe(true);
    expect(setViewedFiles("s1", { "a.ts": "1abcdefg" })).toBe(true);
  });

  it("hands back the same list for every chat that is being watched, however many there are", () => {
    const chats = Array.from({ length: 40 }, (_, i) => `chat-${i}`);
    const stops = chats.map((chat) => {
      addTrayNote(chat, page, "a note");
      return subscribeReview(chat, () => undefined);
    });
    const first = chats.map((chat) => trayNotes(chat));
    chats.forEach((chat, i) => expect(trayNotes(chat)).toBe(first[i]));
    stops.forEach((stop) => stop());
  });

  it("drops only the notes that were sent, so one added meanwhile stays", () => {
    const a = addTrayNote("s1", line, "a")!;
    const b = addTrayNote("s1", page, "b")!;
    const sending = [a.id, b.id];
    const c = addTrayNote("s1", page, "c")!;
    notesSent("s1", sending);
    expect(trayNotes("s1").map((note) => note.id)).toEqual([c.id]);
  });
});

describe("the tray is saved with the chat", () => {
  it("survives a restart", async () => {
    const a = addTrayNote("s1", line, "Handle a missing cookie.")!;
    const b = addTrayNote("s1", page, "Too wide on a phone.")!;
    await restart(db);
    expect(trayNotes("s1")).toEqual([a, b]);
  });

  it("lives beside the typed text and the stash, and outlasts a send of that text", async () => {
    setComposerDraft("s1", "typed");
    setComposerStash("s1", "held for later");
    const a = addTrayNote("s1", line, "a")!;
    await restart(db);
    expect(getComposerDraft("s1")).toBe("typed");
    expect(getComposerStash("s1")).toBe("held for later");
    expect(trayNotes("s1")).toEqual([a]);
    expect(db.drafts.get("s1")?.review).toBeTruthy();

    setComposerDraft("s1", "");
    setComposerStash("s1", undefined);
    await restart(db);
    expect(trayNotes("s1")).toEqual([a]);
  });

  it("leaves no row behind once the last note is gone", async () => {
    const a = addTrayNote("s1", line, "a")!;
    await flushChatState();
    expect(db.drafts.has("s1")).toBe(true);
    removeTrayNote("s1", a.id);
    await flushChatState();
    expect(db.drafts.has("s1")).toBe(false);
  });

  it("moves with the chat, and loses no note when both chats have some", async () => {
    addTrayNote("s1", line, "from the first chat");
    addTrayNote("s2", page, "already in the second");
    moveComposerDraft("s1", "s2");
    await restart(db);
    expect(trayNotes("s1")).toEqual([]);
    expect(trayNotes("s2").map((note) => note.body).sort()).toEqual([
      "already in the second",
      "from the first chat",
    ]);
  });

  it("shows another window's notes after the chat is read again", async () => {
    const other = { id: "n1", where: page, body: "from the other window", at: 5 };
    db.drafts.set("s1", { text: "", attachmentsJson: "[]", review: JSON.stringify({ notes: [other] }) });
    await refreshSavedChatState("s1");
    expect(trayNotes("s1")).toEqual([other]);
  });

  it("drops saved notes it cannot read instead of failing", async () => {
    const good = { id: "n1", where: page, body: "kept", at: 5 };
    db = database({
      broken: { text: "", attachmentsJson: "[]", review: "{not json" },
      mixed: {
        text: "",
        attachmentsJson: "[]",
        review: JSON.stringify({ notes: [good, { id: "n2", where: { kind: "nowhere" }, body: "x", at: 1 }] }),
      },
      wrong: { text: "", attachmentsJson: "[]", review: JSON.stringify(["a", "b"]) },
    });
    await restart(db);
    expect(trayNotes("broken")).toEqual([]);
    expect(trayNotes("mixed")).toEqual([good]);
    expect(trayNotes("wrong")).toEqual([]);
  });
});

describe("viewed ticks", () => {
  it("are saved with the chat and are not touched by notes coming and going", async () => {
    setViewedFiles("s1", { "src/auth.ts": "abc" });
    const a = addTrayNote("s1", line, "a")!;
    notesSent("s1", [a.id]);
    await restart(db);
    expect(viewedFiles("s1")).toEqual({ "src/auth.ts": "abc" });
    expect(trayNotes("s1")).toEqual([]);
    expect(viewedFiles("s2")).toEqual({});
  });

  it("hand back the same ticks while nothing changes, and leave no row when cleared", async () => {
    setViewedFiles("s1", { "src/auth.ts": "abc" });
    expect(viewedFiles("s1")).toBe(viewedFiles("s1"));
    setViewedFiles("s1", {});
    await flushChatState();
    expect(db.drafts.has("s1")).toBe(false);
  });
});

describe("listening to a chat's tray", () => {
  it("is told of each change to that chat, and of nothing else", () => {
    const heard = vi.fn();
    const stop = subscribeReview("s1", heard);
    const a = addTrayNote("s1", line, "a")!;
    expect(heard).toHaveBeenCalledTimes(1);
    addTrayNote("s1", line, "  ");
    addTrayNote("s2", line, "another chat");
    expect(heard).toHaveBeenCalledTimes(1);
    editTrayNote("s1", a.id, "a, reworded");
    setViewedFiles("s1", { "src/auth.ts": "abc" });
    expect(heard).toHaveBeenCalledTimes(3);
    stop();
    removeTrayNote("s1", a.id);
    expect(heard).toHaveBeenCalledTimes(3);
  });

  it("is told when another window's notes are read in", async () => {
    const heard = vi.fn();
    subscribeReview("s1", heard);
    const other = { id: "n1", where: page, body: "from the other window", at: 5 };
    db.drafts.set("s1", { text: "", attachmentsJson: "[]", review: JSON.stringify({ notes: [other] }) });
    await refreshSavedChatState("s1");
    expect(heard).toHaveBeenCalled();
  });
});
