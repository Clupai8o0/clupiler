import { beforeEach, describe, expect, it, vi } from "vitest";
import { newSession } from "../../features/sessions/model/session";
import { newTab } from "../../features/workspace/model/layout";
import { collectWorkspaceSnapshot } from "../../features/workspace/model/workspaceSnapshot";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: vi.fn().mockResolvedValue(true),
  message: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./windowTransferBootstrap", () => ({
  loadWindowTransfer: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../features/sessions/data/sessionStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../features/sessions/data/sessionStore")>();
  return {
    ...actual,
    loadWorkspaceSnapshot: vi.fn().mockResolvedValue(null),
    listInFlightSessions: vi.fn().mockResolvedValue([]),
    listSessionsByProject: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
    upsertSession: vi.fn().mockResolvedValue(null),
    saveWorkspaceSnapshot: vi.fn().mockResolvedValue(undefined),
    replaceInFlightSessions: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("../../integrations/harness/core/registry", () => ({
  bindHarnessSession: vi.fn(),
  isLiveHarness: vi.fn(),
  forgetHarnessSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../integrations/harness/core/child", () => ({
  killAllChildren: vi.fn().mockResolvedValue(undefined),
}));

/**
 * The app was restoring its chats when the quit came: no window has registered
 * its live state yet, so the quit saves what start-up had loaded so far.
 */
async function quitDuringStartUp() {
  vi.resetModules();
  const store = await import("../../features/sessions/data/sessionStore");
  // One mocked store serves every test, so a save made to fail must not leak on.
  vi.mocked(store.upsertSession).mockReset().mockResolvedValue(null);
  vi.mocked(store.saveWorkspaceSnapshot).mockReset().mockResolvedValue(undefined);
  vi.mocked(store.replaceInFlightSessions).mockReset().mockResolvedValue(undefined);
  const sessions = ["a1", "a2", "a3"].map((id) => ({
    ...newSession("cursor", "/alpha"),
    id,
    blocks: [{ id: `user-${id}`, role: "user" as const, text: "hello" }],
  }));
  const tabs = sessions.map((session) => ({ ...newTab(session.id), id: `tab-${session.id}` }));
  vi.mocked(store.loadWorkspaceSnapshot).mockResolvedValue(
    collectWorkspaceSnapshot(tabs, sessions, tabs[0].id, "/alpha", new Map()),
  );
  vi.mocked(store.getSession).mockImplementation(
    async (id: string) => sessions.find((session) => session.id === id) ?? null,
  );
  const { handleQuitRequested } = await import("./appLifecycle");
  const savesOf = (id: string) =>
    vi.mocked(store.upsertSession).mock.calls.filter(([session]) => session.id === id).length;
  return { store, handleQuitRequested, savesOf };
}

describe("quitting while start-up is still restoring chats", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("saves each chat once and lets the quit go on when every save works", async () => {
    const { store, handleQuitRequested, savesOf } = await quitDuringStartUp();
    expect(await handleQuitRequested()).toBe(true);
    expect([savesOf("a1"), savesOf("a2"), savesOf("a3")]).toEqual([1, 1, 1]);
    expect(store.saveWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(store.replaceInFlightSessions).toHaveBeenCalledTimes(1);
  });

  it("tries a chat's save once more when the first try fails, and the quit goes on", async () => {
    const { store, handleQuitRequested, savesOf } = await quitDuringStartUp();
    let failed = false;
    vi.mocked(store.upsertSession).mockImplementation(async (session) => {
      if (session.id === "a2" && !failed) {
        failed = true;
        throw new Error("database is locked");
      }
      return null;
    });
    expect(await handleQuitRequested()).toBe(true);
    expect(savesOf("a2")).toBe(2);
    expect([savesOf("a1"), savesOf("a3")]).toEqual([1, 1]);
  });

  it("refuses the quit when a chat still cannot be saved, after trying every other chat", async () => {
    const { store, handleQuitRequested, savesOf } = await quitDuringStartUp();
    vi.mocked(store.upsertSession).mockImplementation(async (session) => {
      if (session.id === "a1") {
        throw new Error("database is locked");
      }
      return null;
    });
    expect(await handleQuitRequested()).toBe(false);
    expect(savesOf("a1")).toBe(2);
    expect([savesOf("a2"), savesOf("a3")]).toEqual([1, 1]);
    // The rest is still saved, in case the app is closed anyway.
    expect(store.saveWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(store.replaceInFlightSessions).toHaveBeenCalledTimes(1);
  });

  it("still saves the list of interrupted chats when the open tabs cannot be saved", async () => {
    const { store, handleQuitRequested } = await quitDuringStartUp();
    vi.mocked(store.saveWorkspaceSnapshot).mockRejectedValue(new Error("disk full"));
    expect(await handleQuitRequested()).toBe(false);
    expect(store.replaceInFlightSessions).toHaveBeenCalledTimes(1);
  });

  it("lets the quit go on when the open tabs save on the second try", async () => {
    const { store, handleQuitRequested } = await quitDuringStartUp();
    vi.mocked(store.saveWorkspaceSnapshot).mockRejectedValueOnce(new Error("disk full"));
    expect(await handleQuitRequested()).toBe(true);
    expect(store.saveWorkspaceSnapshot).toHaveBeenCalledTimes(2);
  });

  it("refuses the quit when the open tabs cannot be saved after a second try", async () => {
    const { store, handleQuitRequested } = await quitDuringStartUp();
    vi.mocked(store.saveWorkspaceSnapshot).mockRejectedValue(new Error("disk full"));
    expect(await handleQuitRequested()).toBe(false);
    expect(store.saveWorkspaceSnapshot).toHaveBeenCalledTimes(2);
  });

  it("refuses the quit when the list of interrupted chats cannot be saved after a second try", async () => {
    const { store, handleQuitRequested } = await quitDuringStartUp();
    vi.mocked(store.replaceInFlightSessions).mockRejectedValue(new Error("disk full"));
    expect(await handleQuitRequested()).toBe(false);
    expect(store.replaceInFlightSessions).toHaveBeenCalledTimes(2);
  });

  it("saves again and quits when asked a second time, once the save works", async () => {
    const { store, handleQuitRequested, savesOf } = await quitDuringStartUp();
    vi.mocked(store.upsertSession).mockRejectedValue(new Error("database is locked"));
    expect(await handleQuitRequested()).toBe(false);
    vi.mocked(store.upsertSession).mockReset().mockResolvedValue(null);
    expect(await handleQuitRequested()).toBe(true);
    expect([savesOf("a1"), savesOf("a2"), savesOf("a3")]).toEqual([1, 1, 1]);
  });
});
