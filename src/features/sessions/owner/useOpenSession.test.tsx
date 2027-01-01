// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreTidyFolder } from "../../tidy/model/folderCleanup";
import * as chatState from "../data/chatStateStore";
import { WindowModelRuns } from "../data/sessionCache";
import { repairSession } from "../data/sessionStore";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { keepMovedChat, resetChatOwnership } from "./chatOwnership";
import { claimOpenChats } from "./chatOwnershipTauri";
import { useOpenSession } from "./useOpenSession";

vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn() }));
vi.mock("../../../integrations/harness", () => ({ bindHarnessSession: vi.fn(), isLiveHarness: vi.fn() }));
vi.mock("../../tidy/model/folderCleanup", () => ({ restoreTidyFolder: vi.fn(async () => {}) }));
vi.mock("../runtime/chatTurns", () => ({ chatRuntime: vi.fn() }));
vi.mock("../data/sessionStore", () => ({
  persistFingerprint: (session: Session) => session.id,
  repairSession: vi.fn(async (session: Session) => session),
}));
vi.mock("./chatOwnershipTauri", () => ({ claimOpenChats: vi.fn(async () => new Set<string>()) }));

let root: Root;
let opened: ReturnType<typeof useOpenSession>;

function renderOpen(chat: Session) {
  const store = new SessionStateStore([]);
  const args = {
    sessionsRef: store.ref,
    setSessions: store.setState,
    openingSessionIds: { current: new Set<string>() },
    invalidateLoadedSession: vi.fn(),
    loadStoredSession: vi.fn(async () => chat),
    removingSessionIds: { current: new Set<string>() },
    refreshHistory: vi.fn(async () => {}),
    sidebarCwd: chat.cwd,
    loadedSessionCache: { current: new Map([[chat.id, chat]]) },
    windowRuns: new WindowModelRuns(),
    lastPersisted: { current: new Map<string, string>() },
  };
  function Tree() {
    opened = useOpenSession({ ...args, late: () => ({ ensureOpenSessionRef }) });
    const ensureOpenSessionRef = useRef(opened.ensureOpenSession);
    ensureOpenSessionRef.current = opened.ensureOpenSession;
    return null;
  }
  act(() => root.render(<Tree />));
  return args;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  resetChatOwnership();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useOpenSession", () => {
  it("holds the chat while claiming it and loads only after the claim resolves", async () => {
    const chat = newSession("cursor", "/repo");
    const args = renderOpen(chat);
    let claim!: (viewed: Set<string>) => void;
    vi.mocked(claimOpenChats).mockReturnValueOnce(new Promise((done) => { claim = done; }));
    const opening = opened.ensureOpenSession(chat.id);
    expect(claimOpenChats).toHaveBeenCalledWith([chat.id]);
    expect(args.openingSessionIds.current.has(chat.id)).toBe(true);
    expect(args.loadStoredSession).not.toHaveBeenCalled();
    claim(new Set());
    expect(await opening).toBe(chat);
    expect(args.loadedSessionCache.current.has(chat.id)).toBe(false);
    expect(args.sessionsRef.current).toEqual([chat]);
    expect(repairSession).toHaveBeenCalledWith(chat, { persist: false });

    expect(await opened.ensureOpenSession(chat.id)).toBe(chat);
    expect(claimOpenChats).toHaveBeenCalledTimes(1);
    expect(args.loadStoredSession).toHaveBeenCalledTimes(1);
  });

  it("opens another window's busy chat as an idle viewer without restoring or repairing it", async () => {
    const chat = { ...newSession("cursor", "/repo"), busy: true };
    vi.mocked(claimOpenChats).mockResolvedValueOnce(new Set([chat.id]));
    const args = renderOpen(chat);
    const viewed = await opened.ensureOpenSession(chat.id);
    expect(viewed).toMatchObject({ id: chat.id, busy: false });
    expect(args.sessionsRef.current).toEqual([viewed]);
    expect(restoreTidyFolder).not.toHaveBeenCalled();
    expect(repairSession).not.toHaveBeenCalled();
  });

  it("refuses to replace an unread Mono and retries the moved chat on the next open", async () => {
    const chat = newSession("cursor", "/repo");
    keepMovedChat(chat.id);
    vi.spyOn(chatState, "refreshSavedChatState").mockResolvedValueOnce({
      ok: false, draftChanged: false,
    });
    const args = renderOpen(chat);
    await expect(opened.openMonoChat(chat.id)).rejects.toThrow("could not be read here");
    expect(opened.unreadOpens.current.has(chat.id)).toBe(true);
    expect(args.sessionsRef.current).toEqual([]);
    expect(args.openingSessionIds.current.has(chat.id)).toBe(false);
    expect(args.refreshHistory).toHaveBeenCalledWith(chat.cwd);

    expect(await opened.openMonoChat(chat.id)).toBe(chat);
    expect(args.invalidateLoadedSession).toHaveBeenCalledTimes(2);
    expect(opened.unreadOpens.current.has(chat.id)).toBe(false);
  });
});
