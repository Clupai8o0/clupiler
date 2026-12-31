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
  forgetDraft,
  forgetRuntime,
  resetSavedChatState,
  saveDraft,
  saveRuntime,
  savedDraft,
  savedRuntime,
  setChatStateBackend,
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
  it("does not keep a draft saved or readable", async () => {
    await makeViewed("c1");
    saveDraft("c1", { text: "typed", attachments: [] });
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