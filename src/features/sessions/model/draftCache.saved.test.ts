import { beforeEach, describe, expect, it } from "vitest";
import {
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
  getComposerStash,
  hostChatDraftKey,
  moveComposerDraft,
  resetComposerDrafts,
  returnToComposer,
  setComposerAttachments,
  setComposerDraft,
  setComposerStash,
} from "./draftCache";
import type { Attachment } from "./session";

function database(rows: Record<string, SavedDraftRow> = {}) {
  const drafts = new Map(Object.entries(rows));
  const files = new Map<string, string>();
  const backend: ChatStateBackend = {
    loadAll: async () => ({ runtimes: {}, drafts: Object.fromEntries(drafts) }),
    loadOne: async (key) => (drafts.has(key) ? { draft: drafts.get(key)! } : {}),
    setRuntime: async () => undefined,
    removeRuntime: async () => undefined,
    setDraft: async (key, text, attachmentsJson, stash) => {
      drafts.set(key, { text, attachmentsJson, stash });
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
