import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addTrayNote,
  editTrayNote,
  notesSent,
  removeTrayNote,
  setViewedFiles,
  subscribeReview,
  trayNotes,
  viewedFiles,
} from "../../reviewNotes/model/noteTray";
import { MAX_NOTES } from "../../reviewNotes/model/reviewNotes";
import {
  claimChats, finishAdoption, resetChatOwnership, setChatOwnerBackend, subscribeAdopted, takeMovedChat,
} from "../owner/chatOwnership";
import {
  dropUnsavedChatState,
  flushChatState,
  loadSavedChatState,
  refreshSavedChatState,
  resetSavedChatState,
  setChatStateBackend,
  type ChatStateBackend,
  type SavedDraftRow,
} from "../data/chatStateStore";
import {
  clearComposerDraft,
  composerDraft,
  getComposerAttachments,
  getComposerDraft,
  getComposerMcpTags,
  getComposerStash,
  getStashedMcpTags,
  hostChatDraftKey,
  moveComposerDraft,
  resetComposerDrafts,
  returnToComposer,
  setComposerAttachments,
  setComposerDraft,
  setComposerMcpTags,
  setComposerStash,
} from "./draftCache";
import type { Attachment } from "./session";
import { newMcpTag } from "./mcpPicker";

function database(rows: Record<string, SavedDraftRow> = {}) {
  const drafts = new Map(Object.entries(rows));
  const files = new Map<string, string>();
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
    storeAttachment: async (key, name, data) => {
      const path = `/data/chat-attachments/${key}/${files.size}-${name}`;
      files.set(path, data);
      return path;
    },
  };
  return { backend, drafts, files };
}

const pasted = (id: string): Attachment => ({
  id,
  name: `${id}.png`,
  mimeType: "image/png",
  kind: "image",
  size: 4,
  data: "QUJDRA==",
  previewUrl: `blob:${id}`,
});

/** What a restart does to this module: memory gone, the database read again. */
async function restart(db: ReturnType<typeof database>) {
  await flushChatState();
  resetComposerDrafts();
  resetSavedChatState();
  setChatStateBackend(db.backend);
  await loadSavedChatState();
}

beforeEach(() => {
  resetComposerDrafts();
  resetSavedChatState();
});

describe("typed text is saved", () => {
  it("gives a large stash its own text budget, independent of the next draft and files", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    const large = "x".repeat(1200 * 1024);
    setComposerStash("s1", large);
    setComposerDraft("s1", "next");
    await restart(db);
    expect(getComposerDraft("s1")).toBe("next");
    expect(getComposerStash("s1")?.length).toBe(large.length);
    expect(db.drafts.get("s1")?.attachmentsJson).toBe("[]");
  });

  it("keeps a stash alone or with a draft and files until the chat is cleared", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerStash("s1", "after this");
    await restart(db);
    expect(getComposerStash("s1")).toBe("after this");
    expect(getComposerDraft("s1")).toBeUndefined();
    setComposerDraft("s1", "before that");
    setComposerAttachments("s1", [pasted("a")]);
    moveComposerDraft("s1", "s2");
    await restart(db);
    expect(getComposerStash("s1")).toBeUndefined();
    expect(getComposerStash("s2")).toBe("after this");
    expect(getComposerDraft("s2")).toBe("before that");
    expect(getComposerAttachments("s2")).toHaveLength(1);
    clearComposerDraft("s2");
    await restart(db);
    expect(getComposerStash("s2")).toBeUndefined();
    expect(db.drafts.size).toBe(0);
  });

  it("as it is typed, and is back after a restart", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("s1", "half a thou");
    setComposerDraft("s1", "half a thought");
    await flushChatState();
    expect(db.drafts.get("s1")?.text).toBe("half a thought");
    await restart(db);
    expect(getComposerDraft("s1")).toBe("half a thought");
    expect(composerDraft("s1").text).toBe("half a thought");
  });

  it("for a chat no tab shows, under its own key", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft(hostChatDraftKey("abc"), "for the other machine");
    await restart(db);
    expect(getComposerDraft(hostChatDraftKey("abc"))).toBe("for the other machine");
  });

  it("is gone once sent or emptied, after a restart too", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("s1", "sent in a moment");
    setComposerDraft("s2", "deleted in a moment");
    await flushChatState();
    clearComposerDraft("s1");
    setComposerDraft("s2", "");
    await restart(db);
    expect(db.drafts.size).toBe(0);
    expect(getComposerDraft("s1")).toBeUndefined();
    expect(getComposerDraft("s2")).toBeUndefined();
  });

  it("follows the chat to its new id", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("blank", "typed before the first send");
    setComposerAttachments("blank", [pasted("a")]);
    moveComposerDraft("blank", "real");
    await restart(db);
    expect(getComposerDraft("blank")).toBeUndefined();
    expect(getComposerAttachments("blank")).toEqual([]);
    expect(getComposerDraft("real")).toBe("typed before the first send");
    expect(getComposerAttachments("real")).toHaveLength(1);
  });

  it("when text comes back to a chat whose box is closed", async () => {
    const db = database({ s1: { text: "already typed", attachmentsJson: "[]" } });
    setChatStateBackend(db.backend);
    await loadSavedChatState();
    returnToComposer("s1", "a message that was not sent");
    await restart(db);
    expect(getComposerDraft("s1")).toBe("already typed\n\na message that was not sent");
  });

  it("without a database, text is still kept for this run", () => {
    setComposerDraft("s1", "no database here");
    expect(getComposerDraft("s1")).toBe("no database here");
  });
});

describe("attached files are saved with the typed text", () => {
  it("and outlive the box being closed", () => {
    setComposerAttachments("s1", [pasted("a")]);
    const [kept] = getComposerAttachments("s1");
    expect(kept.data).toBe("QUJDRA==");
    // The thumbnail link dies with the box that made it.
    expect(kept).not.toHaveProperty("previewUrl");
  });

  it("as files, and are back after a restart", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("s1", "see this");
    setComposerAttachments("s1", [pasted("a")]);
    await flushChatState();
    expect(db.drafts.get("s1")?.attachmentsJson).not.toContain("QUJDRA==");
    await restart(db);
    const [back] = getComposerAttachments("s1");
    expect(back.name).toBe("a.png");
    expect(db.files.get(back.path!)).toBe("QUJDRA==");
    expect(getComposerDraft("s1")).toBe("see this");
  });

  it("even with no text typed", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerAttachments("s1", [pasted("a")]);
    await restart(db);
    expect(getComposerAttachments("s1")).toHaveLength(1);
    expect(getComposerDraft("s1")).toBeUndefined();
  });

  it("and stay when only the text is emptied", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("s1", "words");
    setComposerAttachments("s1", [pasted("a")]);
    setComposerDraft("s1", "");
    await restart(db);
    expect(getComposerAttachments("s1")).toHaveLength(1);
  });

  it("and go when removed or sent", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("s1", "words");
    setComposerAttachments("s1", [pasted("a")]);
    setComposerAttachments("s1", []);
    setComposerAttachments("s2", [pasted("b")]);
    clearComposerDraft("s2");
    await restart(db);
    expect(getComposerAttachments("s1")).toEqual([]);
    expect(getComposerDraft("s1")).toBe("words");
    expect(getComposerAttachments("s2")).toEqual([]);
    expect(db.drafts.has("s2")).toBe(false);
  });
});

describe("another window changed the draft", () => {
  it("shows what the database has once the chat is read again, not this window's older copy", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    setComposerDraft("s1", "typed here");
    setComposerAttachments("s1", [pasted("a")]);
    composerDraft("s1");
    await flushChatState();
    // The other window sent it.
    db.drafts.delete("s1");
    await refreshSavedChatState("s1");
    expect(getComposerDraft("s1")).toBeUndefined();
    expect(getComposerAttachments("s1")).toEqual([]);
    expect(composerDraft("s1").text).toBe("");
    // Or typed something else.
    db.drafts.set("s1", { text: "typed there", attachmentsJson: "[]" });
    await refreshSavedChatState("s1");
    expect(getComposerDraft("s1")).toBe("typed there");
    expect(composerDraft("s1").text).toBe("typed there");
  });
});

describe("a stash is saved without its keys", () => {
  it("saves a key-shaped value as its marker", () => {
    const key = `sk-${"a1B2c3D4".repeat(4)}`;
    setComposerStash("s1", `export OPENAI=${key} for later`);
    expect(getComposerStash("s1")).toBe(`export OPENAI=[key hidden ····${key.slice(-4)}] for later`);
  });
});

describe("a review beside the composer draft", () => {
  const page = { kind: "preview", path: "index.html" } as const;
  const full = Array.from({ length: MAX_NOTES }, (_, at) => ({
    id: String(at), at, body: "keep", where: page,
  }));

  async function watchChat(moved = false) {
    let mine = false;
    let ownerChanged: (value: unknown) => void;
    setChatOwnerBackend({
      claim: async () => [{ chatId: "s1", owner: "other", mine, moved }],
      release: vi.fn(), publish: vi.fn(), action: vi.fn(), take: vi.fn(), reply: vi.fn(),
      watched: vi.fn(),
      listen: async (event, handler) => {
        if (event === "chat_owner_changed") {
          ownerChanged = handler;
        }
        return () => undefined;
      },
    });
    await claimChats(["s1"]);
    return async (adopting = false) => {
      mine = true;
      if (adopting) {
        const adopted = new Promise<string>((resolve) => subscribeAdopted(resolve));
        ownerChanged({ chatId: "s1" });
        await adopted;
      } else {
        await claimChats(["s1"]);
      }
    };
  }

  it("merges notes once by id, ticks by path, and keeps the destination's text and files", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    const first = addTrayNote("s1", page, "first")!;
    const second = addTrayNote("s2", page, "second")!;
    const tag = newMcpTag({
      provider: "codex", scope: "user", name: "docs", configPath: "/config.toml",
      transport: "stdio", enabled: true,
    }, []);
    const lines = composerDraft("s2");
    setComposerDraft("s2", "typed");
    setComposerStash("s2", tag.token, [tag]);
    setComposerAttachments("s2", [pasted("a")]);
    setViewedFiles("s1", { a: "old" });
    setViewedFiles("s2", { b: "new" });
    await flushChatState();
    // A prior move could have written the new row before removing the old one.
    db.drafts.get("s2")!.review = JSON.stringify({ notes: [first, second], viewed: { b: "new" } });
    await refreshSavedChatState("s2");
    moveComposerDraft("s1", "s2");
    expect(composerDraft("s2")).toBe(lines);
    expect(getStashedMcpTags("s2")).toEqual([tag]);
    await restart(db);
    expect(db.drafts.has("s1")).toBe(false);
    expect(trayNotes("s2")).toEqual([first, second]);
    expect(viewedFiles("s2")).toEqual({ a: "old", b: "new" });
    expect(getComposerDraft("s2")).toBe("typed");
    expect(getComposerStash("s2")).toBe(tag.token);
    expect(getComposerAttachments("s2")).toHaveLength(1);
  });

  it("does not prepend text or stash twice when retrying a move after a crash", async () => {
    const db = database({
      s1: { text: "a", stash: "one", attachmentsJson: "[]" },
      s2: { text: "a\n\nb", stash: "one\n\ntwo", attachmentsJson: "[]" },
    });
    await restart(db);
    addTrayNote("s1", page, "keep");
    moveComposerDraft("s1", "s2");
    await restart(db);
    expect(getComposerDraft("s2")).toBe("a\n\nb");
    expect(getComposerStash("s2")).toBe("one\n\ntwo");
    expect(trayNotes("s2")).toHaveLength(1);
  });

  it("retains the line owners and server picks of both composers on a move", () => {
    for (const key of ["left", "right"]) {
      const tag = newMcpTag({
        provider: "codex", scope: "user", name: key, configPath: "/config.toml",
        transport: "stdio", enabled: true,
      }, []);
      composerDraft(key).pick(key, key, true);
      setComposerDraft(key, key + "\n" + tag.token);
      setComposerMcpTags(key, [tag]);
      setComposerStash(key, tag.token, [tag]);
      addTrayNote(key, page, key);
    }
    moveComposerDraft("left", "right");
    expect(getComposerMcpTags("right")).toHaveLength(2);
    expect(getStashedMcpTags("right")).toHaveLength(2);
    expect(composerDraft("right").pick("left", "left", false)).toBe("removeLine");
    expect(composerDraft("right").pick("right", "right", false)).toBe("removeLine");
  });

  it("gives different servers with the same tag distinct tokens when drafts meet", () => {
    for (const provider of ["codex", "claude"] as const) {
      const tag = newMcpTag({
        provider, scope: "user", name: "docs", configPath: "/config.toml", transport: "stdio",
      }, []);
      setComposerDraft(provider, tag.token);
      setComposerMcpTags(provider, [tag]);
      setComposerStash(provider, tag.token, [tag]);
    }
    moveComposerDraft("codex", "claude");
    expect(getComposerDraft("claude")).toBe("@mcp/codex/docs\n\n@mcp/docs");
    expect(getComposerStash("claude")).toBe(getComposerDraft("claude"));
    expect(getComposerMcpTags("claude")).toHaveLength(2);
    expect(getStashedMcpTags("claude")).toEqual(getComposerMcpTags("claude"));
  });

  it("ignores unchanged notes, reordered ticks and refreshes of only the text", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    const note = addTrayNote("s1", page, "first")!;
    setViewedFiles("s1", { a: "1", b: "2" });
    await flushChatState();
    const list = trayNotes("s1");
    const ticks = viewedFiles("s1");
    const heard = vi.fn();
    const stop = subscribeReview("s1", heard);
    editTrayNote("s1", note.id, " first ");
    removeTrayNote("s1", "missing");
    notesSent("s1", ["missing"]);
    setViewedFiles("s1", { b: "2", a: "1" });
    db.drafts.get("s1")!.text = "typed elsewhere";
    await refreshSavedChatState("s1");
    expect(trayNotes("s1")).toBe(list);
    expect(viewedFiles("s1")).toBe(ticks);
    expect(heard).not.toHaveBeenCalled();
    db.drafts.delete("s1");
    await refreshSavedChatState("s1");
    expect(heard).toHaveBeenCalledTimes(1);
    expect(trayNotes("s1")).toEqual([]);
    stop();
  });

  it("does not evict a note or tick to make room for a new note", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    addTrayNote("s1", page, "keep");
    setViewedFiles("s1", { a: "x".repeat(2 * 1024 * 1024 - 1024) });
    const list = trayNotes("s1");
    const heard = vi.fn();
    const stop = subscribeReview("s1", heard);
    expect(addTrayNote("s1", page, "界".repeat(500))).toBeUndefined();
    expect(trayNotes("s1")).toBe(list);
    expect(heard).not.toHaveBeenCalled();
    stop();
    await restart(db);
    expect(trayNotes("s1")).toEqual(list);
    expect(viewedFiles("s1").a.length).toBe(2 * 1024 * 1024 - 1024);
  });

  it("refuses an addition beside text the store cannot save", () => {
    setComposerDraft("s1", "x".repeat(2 * 1024 * 1024 + 1));
    expect(addTrayNote("s1", page, "unsavable")).toBeUndefined();
    expect(trayNotes("s1")).toEqual([]);
  });

  it("stores markers for keys in note bodies and quoted lines, just like the stash", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    const key = `sk-${"a1B2c3D4".repeat(4)}`;
    const note = addTrayNote("s1", { ...page, quote: key }, key)!;
    await flushChatState();
    expect(db.drafts.get("s1")!.review).not.toContain(key);
    editTrayNote("s1", note.id, "changed " + key);
    await restart(db);
    expect(db.drafts.get("s1")!.review).not.toContain(key);
    expect(trayNotes("s1")[0].body).toContain("changed [key hidden");
  });

  it("shows the owner's latest review beside local edits and keeps both on takeover", async () => {
    const old = { id: "sent", at: 1, body: "sent", where: page };
    const next = { ...old, id: "next", body: "new" };
    const db = database({
      s1: { text: "owner", attachmentsJson: "[]", review: JSON.stringify({ notes: [old] }) },
    });
    await restart(db);
    try {
      const takeOver = await watchChat();
      setComposerDraft("s1", "viewer");
      expect(trayNotes("s1")).toEqual([old]);
      const local = addTrayNote("s1", page, "mine");
      await flushChatState();
      expect(db.drafts.get("s1")!.text).toBe("owner");
      db.drafts.get("s1")!.review = JSON.stringify({ notes: [next] });
      await refreshSavedChatState("s1");
      expect(trayNotes("s1")).toEqual([next, local]);
      await takeOver();
      // A quit can be the first thing to happen after takeover.
      await restart(db);
      expect(getComposerDraft("s1")).toBe("viewer\n\nowner");
      expect(trayNotes("s1")).toEqual([next, local]);
    } finally {
      resetChatOwnership();
    }
  });

  it("saves typing after takeover even while the two trays cannot fit together", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    try {
      const takeOver = await watchChat();
      const local = addTrayNote("s1", page, "local")!;
      setComposerDraft("s1", "viewer");
      db.drafts.set("s1", { text: "owner", attachmentsJson: "[]", review: JSON.stringify({ notes: full }) });
      await refreshSavedChatState("s1");
      await takeOver();
      expect(getComposerDraft("s1")).toBe("viewer\n\nowner");
      setComposerDraft("s1", "updated");
      await expect(flushChatState()).rejects.toThrow("review");
      expect(db.drafts.get("s1")!.text).toBe("updated");
      expect(trayNotes("s1")).toEqual([local]);
      notesSent("s1", [local.id]);
      await restart(db);
      expect(trayNotes("s1")).toEqual(full);
    } finally {
      resetChatOwnership();
    }
  });

  it("does not promote a viewer's text between dropping stale state and reading the owner's row", async () => {
    const db = database({ s1: { text: "old", attachmentsJson: "[]", review: '{"viewed":{"a":"1"}}' } });
    await restart(db);
    try {
      const takeOver = await watchChat();
      setComposerDraft("s1", "local");
      const stop = subscribeReview("s1", () => viewedFiles("s1"));
      await takeOver();
      db.drafts.set("s1", { text: "owner", attachmentsJson: "[]", review: '{"viewed":{"b":"2"}}' });
      dropUnsavedChatState("s1");
      await refreshSavedChatState("s1");
      expect(getComposerDraft("s1")).toBe("local\n\nowner");
      expect(viewedFiles("s1")).toEqual({ b: "2" });
      stop();
    } finally {
      resetChatOwnership();
    }
  });

  it("does not flush over another owner's changes before the moved chat starts its read", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    try {
      const takeOver = await watchChat(true);
      const local = addTrayNote("s1", page, "local");
      db.drafts.set("s1", { text: "owner", attachmentsJson: "[]" });
      await takeOver();
      await expect(flushChatState()).rejects.toThrow("draft");
      expect(takeMovedChat("s1")).toBe(true);
      dropUnsavedChatState("s1");
      await refreshSavedChatState("s1");
      await restart(db);
      expect(getComposerDraft("s1")).toBe("owner");
      expect(trayNotes("s1")).toEqual([local]);
    } finally {
      resetChatOwnership();
    }
  });

  it("retries a failed takeover read on flush without blocking other chats", async () => {
    const db = database({ s1: { text: "owner", attachmentsJson: "[]" } });
    setChatStateBackend(db.backend);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const takeOver = await watchChat();
      const local = addTrayNote("s1", page, "local");
      await takeOver();
      dropUnsavedChatState("s1");
      const load = db.backend.loadOne;
      db.backend.loadOne = async () => {
        throw new Error("Read failed");
      };
      const read = refreshSavedChatState("s1");
      setComposerDraft("s2", "other");
      await expect(flushChatState()).rejects.toThrow();
      expect((await read).ok).toBe(false);
      expect(db.drafts.get("s2")?.text).toBe("other");
      expect(db.drafts.get("s1")?.text).toBe("owner");
      db.backend.loadOne = load;
      await restart(db);
      expect(getComposerDraft("s1")).toBe("owner");
      expect(trayNotes("s1")).toEqual([local]);
    } finally {
      error.mockRestore();
      resetChatOwnership();
    }
  });

  it("waits for an in-flight takeover read when the first local note arrives during it", async () => {
    const db = database({ s1: { text: "owner", attachmentsJson: "[]", review: '{"viewed":{"a":"1"}}' } });
    setChatStateBackend(db.backend);
    try {
      const takeOver = await watchChat();
      await takeOver();
      dropUnsavedChatState("s1");
      const read = refreshSavedChatState("s1");
      const local = addTrayNote("s1", page, "during read");
      await flushChatState();
      await read;
      await restart(db);
      expect(getComposerDraft("s1")).toBe("owner");
      expect(viewedFiles("s1")).toEqual({ a: "1" });
      expect(trayNotes("s1")).toEqual([local]);
    } finally {
      resetChatOwnership();
    }
  });

  it("finishes an old write before reading the owner's row, and never quits mid-adoption", async () => {
    const db = database();
    setChatStateBackend(db.backend);
    const write = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const save = db.backend.setDraft;
    db.backend.setDraft = async (...args) => {
      await save(...args);
      started.resolve();
      await write.promise;
    };
    // Only the row survives takeover, even when memory once held more image data.
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.backend.storeAttachment = async () => {
      throw new Error("No room");
    };
    setComposerDraft("s1", "owner");
    setComposerAttachments("s1", [{ ...pasted("a"), path: "/tmp/a.png" }]);
    const oldFlush = flushChatState();
    await started.promise;
    try {
      const takeOver = await watchChat();
      const note = addTrayNote("s1", page, "viewer");
      await takeOver(true);
      dropUnsavedChatState("s1");
      const read = refreshSavedChatState("s1");
      db.backend.setDraft = save;
      write.resolve();
      await read;
      await oldFlush.catch(() => undefined);
      await expect(flushChatState()).rejects.toThrow("moving");
      finishAdoption("s1");
      await restart(db);
      expect(getComposerDraft("s1")).toBe("owner");
      expect(getComposerAttachments("s1")).toHaveLength(1);
      expect(trayNotes("s1")).toEqual([note]);
    } finally {
      error.mockRestore();
      write.resolve();
      resetChatOwnership();
    }
  });

  it("keeps an owner's new edit when a viewer removed an older copy", async () => {
    const old = { id: "one", at: 1, body: "old", where: page };
    const edited = { ...old, body: "revised" };
    const db = database({
      s1: { text: "", attachmentsJson: "[]", review: JSON.stringify({ notes: [old] }) },
    });
    await restart(db);
    try {
      const takeOver = await watchChat();
      removeTrayNote("s1", old.id);
      db.drafts.get("s1")!.review = JSON.stringify({ notes: [edited] });
      await refreshSavedChatState("s1");
      await takeOver();
      await restart(db);
      expect(trayNotes("s1")).toEqual([edited]);
    } finally {
      resetChatOwnership();
    }
  });

  it("keeps both drafts if the combined composer text exceeds its budget on takeover", async () => {
    const large = "x".repeat(1100 * 1024);
    const db = database({ s1: { text: large, attachmentsJson: "[]" } });
    await restart(db);
    try {
      const takeOver = await watchChat();
      const note = addTrayNote("s1", page, "mine");
      setComposerDraft("s1", large + "!");
      await takeOver();
      await expect(flushChatState()).rejects.toThrow("draft");
      expect(db.drafts.get("s1")?.text === large).toBe(true);
      setComposerDraft("s1", "shorter");
      await restart(db);
      expect(trayNotes("s1")).toEqual([note]);
      expect(getComposerDraft("s1")?.startsWith("shorter\n\n")).toBe(true);
    } finally {
      resetChatOwnership();
    }
  });

  it("leaves both drafts intact if merging would drop notes past the cap", async () => {
    const notes = full;
    const db = database({ s1: { text: "", attachmentsJson: "[]", review: JSON.stringify({ notes }) } });
    await restart(db);
    expect(addTrayNote("s1", page, "extra")).toBeUndefined();
    const extra = addTrayNote("s2", page, "new");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    moveComposerDraft("s1", "s2");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    await restart(db);
    expect(trayNotes("s1")).toEqual(notes);
    expect(trayNotes("s2")).toEqual([extra]);
  });
});
