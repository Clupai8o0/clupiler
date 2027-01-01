// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedRuntime } from "../runtime/runtimeTypes";
import {
  claimChats,
  resetChatOwnership,
  setChatOwnerBackend,
  type ChatOwnerBackend,
  type ChatOwnerClaim,
} from "./chatOwnership";
import {
  dropUnsavedChatState,
  flushChatState,
  forgetDraft,
  forgetRuntime,
  hasSavedChatState,
  moveDraft,
  refreshSavedChatState,
  resetSavedChatState,
  saveDraft,
  saveRuntime,
  savedDraft,
  savedRuntime,
  setChatStateBackend,
  typedInThisWindow,
  type ChatStateBackend,
} from "../data/chatStateStore";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

async function loadSessionStore() {
  vi.resetModules();
  return import("../data/sessionStore");
}

function persistableSession(id: string) {
  return {
    id,
    cwd: "/tmp/project",
    harness: "cursor" as const,
    model: "",
    modelSettings: {},
    runtimeMode: "supervised" as const,
    title: "hello",
    blocks: [{ id: "user", role: "user" as const, text: "hello" }],
    busy: false,
  };
}

function ownershipBackend(): ChatOwnerBackend {
  return {
    claim: vi.fn(async (ids: string[]): Promise<ChatOwnerClaim[]> =>
      ids.map((chatId) => ({ chatId, owner: "other", mine: false })),
    ),
    release: vi.fn(async () => undefined),
    publish: vi.fn(async () => 1),
    action: vi.fn(async () => undefined),
    take: vi.fn(async () => []),
    reply: vi.fn(async () => undefined),
    watched: vi.fn(async () => ({})),
    listen: vi.fn(async () => () => undefined),
  };
}

function memoryChatBackend(): ChatStateBackend {
  const runtimes = new Map<string, string>();
  const drafts = new Map<string, { text: string; attachmentsJson: string }>();
  return {
    loadAll: async () => ({
      runtimes: Object.fromEntries(runtimes),
      drafts: Object.fromEntries(drafts),
    }),
    loadOne: async (key) => ({
      ...(runtimes.has(key) ? { runtime: runtimes.get(key)! } : {}),
      ...(drafts.has(key) ? { draft: drafts.get(key)! } : {}),
    }),
    setRuntime: async (sessionId, stateJson) => {
      runtimes.set(sessionId, stateJson);
    },
    removeRuntime: async (sessionId) => {
      runtimes.delete(sessionId);
    },
    setDraft: async (key, text, attachmentsJson) => {
      drafts.set(key, { text, attachmentsJson });
    },
    removeDraft: async (key) => {
      drafts.delete(key);
    },
    storeAttachment: async (_key, _name, data) => data,
  };
}

const runtime = (sessionId: string, phase: PersistedRuntime["phase"] = "idle"): PersistedRuntime => ({
  sessionId,
  phase,
  queue: [],
  queuePaused: false,
});

async function makeViewed(chatId: string): Promise<void> {
  setChatOwnerBackend(ownershipBackend());
  await claimChats([chatId]);
}

/** The other window let the chat go, and this one took it over. */
async function makeMine(chatId: string) {
  resetChatOwnership();
  setChatOwnerBackend({
    ...ownershipBackend(),
    claim: vi.fn(async (ids: string[]): Promise<ChatOwnerClaim[]> =>
      ids.map((id) => ({ chatId: id, owner: "me", mine: true })),
    ),
  });
  await claimChats([chatId]);
}

beforeEach(() => {
  localStorage.clear();
  resetChatOwnership();
  resetSavedChatState();
  mocks.invoke.mockReset();
});

afterEach(() => {
  resetChatOwnership();
  resetSavedChatState();
  mocks.invoke.mockReset();
});

describe("upsertSession", () => {
  it("resolves null and does not call the app core for a viewed chat", async () => {
    mocks.invoke.mockResolvedValue({ id: "c1", title: "hello" });
    const { upsertSession } = await loadSessionStore();
    // The fresh store reads the fresh copy of the list, so claim on that one.
    const fresh = await import("./chatOwnership");
    fresh.setChatOwnerBackend(ownershipBackend());
    await fresh.claimChats(["c1"]);
    const result = await upsertSession(persistableSession("c1"));
    fresh.resetChatOwnership();
    expect(result).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("writes a chat this window runs", async () => {
    mocks.invoke.mockResolvedValue({ id: "c1", title: "hello" });
    const { upsertSession } = await loadSessionStore();
    const result = await upsertSession(persistableSession("c1"));
    expect(result).not.toBeNull();
    expect(mocks.invoke).toHaveBeenCalledWith(
      "session_upsert",
      expect.objectContaining({ session: expect.objectContaining({ id: "c1" }) }),
    );
  });
});

describe("chat state store gates for a viewed chat", () => {
  it("keeps what is typed there in this window, and saves none of it", async () => {
    const backend = memoryChatBackend();
    const setDraft = vi.spyOn(backend, "setDraft");
    setChatStateBackend(backend);
    await makeViewed("c1");
    saveDraft("c1", { text: "typed", attachments: [] });
    // The composer is mounted again when the chat changes hands.
    expect(savedDraft("c1")?.text).toBe("typed");
    await flushChatState();
    expect(setDraft).not.toHaveBeenCalled();
  });

  it("goes on with what was typed once the chat is this window's", async () => {
    const backend = memoryChatBackend();
    const setDraft = vi.spyOn(backend, "setDraft");
    setChatStateBackend(backend);
    await makeViewed("c1");
    saveDraft("c1", { text: "typed", attachments: [] });
    await makeMine("c1");
    expect(savedDraft("c1")?.text).toBe("typed");
    await flushChatState();
    expect(setDraft).toHaveBeenCalledWith("c1", "typed", expect.any(String));
  });

  it("keeps both when the window that ran the chat had text typed for it too", async () => {
    const backend = memoryChatBackend();
    setChatStateBackend(backend);
    await makeViewed("c1");
    saveDraft("c1", { text: "typed here", attachments: [] });
    await backend.setDraft("c1", "typed there", "[]");
    // The other window let the chat go; this one read what it saved and took over.
    await makeMine("c1");
    await refreshSavedChatState("c1");
    expect(savedDraft("c1")?.text).toBe("typed here\n\ntyped there");
    // Once: asking again adds nothing.
    expect(savedDraft("c1")?.text).toBe("typed here\n\ntyped there");
  });

  it("keeps what was typed there while its tab is closed, and saves none of it", async () => {
    const backend = memoryChatBackend();
    const setDraft = vi.spyOn(backend, "setDraft");
    setChatStateBackend(backend);
    await makeViewed("c1");
    saveDraft("c1", { text: "typed", attachments: [] });
    // The tab is closed here: this window neither shows nor runs the chat.
    resetChatOwnership();
    expect(savedDraft("c1")?.text).toBe("typed");
    await flushChatState();
    // The saved text is the other window's to write.
    expect(setDraft).not.toHaveBeenCalled();
    // Opened again while the other window still runs it: the text is back.
    await makeViewed("c1");
    expect(savedDraft("c1")?.text).toBe("typed");
  });

  it("forgets what was typed there once it is sent", async () => {
    await makeViewed("c1");
    saveDraft("c1", { text: "typed", attachments: [] });
    forgetDraft("c1");
    expect(savedDraft("c1")).toBeUndefined();
  });
});

describe("what is saved beside a chat this window let go", () => {
  it("does not try again a write refused because another window runs the chat", async () => {
    vi.useFakeTimers();
    try {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const backend = memoryChatBackend();
      const setRuntime = vi
        .spyOn(backend, "setRuntime")
        .mockRejectedValue("Another window runs this chat.");
      setChatStateBackend(backend);
      saveRuntime(runtime("c1", "running"));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(setRuntime).toHaveBeenCalledTimes(1);
      // Nothing is waiting, so the other window's row is taken on the next read.
      await flushChatState();
      expect((await refreshSavedChatState("c1")).ok).toBe(true);
      expect(savedRuntime("c1")).toBeUndefined();
      errors.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps trying a failed write after the chat is let go while nobody else has run it", async () => {
    vi.useFakeTimers();
    try {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const backend = memoryChatBackend();
      const setRuntime = vi
        .spyOn(backend, "setRuntime")
        .mockRejectedValueOnce("database is locked");
      setChatStateBackend(backend);
      saveRuntime(runtime("c1", "running"));
      await vi.advanceTimersByTimeAsync(0);
      expect(setRuntime).toHaveBeenCalledTimes(1);
      // Closing the chat drops nothing: what was not written would be lost.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(setRuntime).toHaveBeenCalledTimes(2);
      errors.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not try a failed write again once another window has the chat", async () => {
    vi.useFakeTimers();
    try {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const backend = memoryChatBackend();
      const setRuntime = vi
        .spyOn(backend, "setRuntime")
        .mockRejectedValueOnce("database is locked");
      setChatStateBackend(backend);
      saveRuntime(runtime("c1", "running"));
      await vi.advanceTimersByTimeAsync(0);
      expect(setRuntime).toHaveBeenCalledTimes(1);
      // Another window took the chat, and this one shows it (or is about to
      // take it over): the app core may accept the old write by then.
      setChatOwnerBackend(ownershipBackend());
      await claimChats(["c1"]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(setRuntime).toHaveBeenCalledTimes(1);
      errors.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("knows whether something is typed here into a chat another window runs", async () => {
    setChatStateBackend(memoryChatBackend());
    saveDraft("c1", { text: "mine", attachments: [] });
    expect(typedInThisWindow("c1")).toBe(false);
    setChatOwnerBackend(ownershipBackend());
    await claimChats(["c1"]);
    expect(typedInThisWindow("c1")).toBe(false);
    saveDraft("c1", { text: "typed while watching", attachments: [] });
    expect(typedInThisWindow("c1")).toBe(true);
    saveDraft("c1", { text: "", attachments: [] });
    expect(typedInThisWindow("c1")).toBe(false);
  });

  it("moves what is typed here into a chat another window runs, and leaves that window's saved text", async () => {
    const backend = memoryChatBackend();
    setChatStateBackend(backend);
    saveDraft("c1", { text: "the owner's", attachments: [] });
    await flushChatState();
    setChatOwnerBackend(ownershipBackend());
    await claimChats(["c1"]);
    saveDraft("c1", { text: "typed while watching", attachments: [] });
    moveDraft("c1", "elsewhere");
    expect(typedInThisWindow("c1")).toBe(false);
    expect(savedDraft("elsewhere")?.text).toBe("typed while watching");
    await flushChatState();
    // The saved text of the chat is its owner's: neither moved nor removed.
    expect((await backend.loadOne("c1")).draft?.text).toBe("the owner's");
    expect((await backend.loadOne("elsewhere")).draft).toBeUndefined();
    // Back under a chat this window only shows, it is typed text again.
    moveDraft("elsewhere", "c1");
    expect(savedDraft("c1")?.text).toBe("typed while watching");
  });

  it("knows whether anything is saved beside a chat", async () => {
    setChatStateBackend(memoryChatBackend());
    expect(hasSavedChatState("c1")).toBe(false);
    saveDraft("c1", { text: "typed", attachments: [] });
    expect(hasSavedChatState("c1")).toBe(true);
    dropUnsavedChatState("c1");
    expect(hasSavedChatState("c1")).toBe(false);
  });

  it("drops what it holds of a chat another window ran since", async () => {
    setChatStateBackend(memoryChatBackend());
    saveRuntime(runtime("c1", "running"));
    saveDraft("c1", { text: "old", attachments: [] });
    dropUnsavedChatState("c1");
    expect(savedRuntime("c1")).toBeUndefined();
    expect(savedDraft("c1")).toBeUndefined();
  });

  it("does not change runtime memory when save is asked", async () => {
    setChatStateBackend(memoryChatBackend());
    saveRuntime(runtime("c1", "running"));
    expect(savedRuntime("c1")?.phase).toBe("running");
    await makeViewed("c1");
    saveRuntime(runtime("c1", "idle"));
    expect(savedRuntime("c1")?.phase).toBe("running");
  });

  it("does not remove draft or runtime while viewed", async () => {
    setChatStateBackend(memoryChatBackend());
    saveDraft("c1", { text: "keep", attachments: [] });
    saveRuntime(runtime("c1", "failed"));
    expect(savedDraft("c1")?.text).toBe("keep");
    expect(savedRuntime("c1")?.phase).toBe("failed");

    await makeViewed("c1");
    forgetDraft("c1");
    forgetRuntime("c1");

    resetChatOwnership();
    expect(savedDraft("c1")?.text).toBe("keep");
    expect(savedRuntime("c1")?.phase).toBe("failed");
  });
});