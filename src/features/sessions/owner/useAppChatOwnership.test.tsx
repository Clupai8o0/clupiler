// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isQuitSaving } from "../../../app/model/appLifecycle";
import { orchestrator } from "../../orchestration/model/orchestration";
import * as chatState from "../data/chatStateStore";
import { WindowModelRuns } from "../data/sessionCache";
import { flushSessionWrites, replaceInFlightSessions } from "../data/sessionStore";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { disposeRuntime, workingRuntimeIds } from "../runtime/appRuntimes";
import * as ownership from "./chatOwnership";
import { useAppChatOwnership } from "./useAppChatOwnership";
import { useChatOwnership } from "./useChatOwnership";

vi.mock("./useChatOwnership", () => ({ useChatOwnership: vi.fn() }));
vi.mock("../../../app/model/appLifecycle", () => ({ isQuitSaving: vi.fn(() => false) }));
vi.mock("../../../integrations/harness", () => ({ bindHarnessSession: vi.fn(), isLiveHarness: vi.fn() }));
vi.mock("../../monos/model/mono", () => ({ isMonoSession: () => false }));
vi.mock("../../orchestration/model/orchestration", () => ({ orchestrator: { letGo: vi.fn() } }));
vi.mock("../../tidy/model/folderCleanup", () => ({ restoreTidyFolder: vi.fn(async () => {}) }));
vi.mock("../runtime/appRuntimes", () => ({
  disposeRuntime: vi.fn(async () => {}),
  subscribeRuntimeWork: vi.fn(),
  workingRuntimeIds: vi.fn(() => []),
}));
vi.mock("../data/sessionStore", () => ({
  flushSessionWrites: vi.fn(async () => {}),
  replaceInFlightSessions: vi.fn(async () => {}),
  peekSession: vi.fn(async () => null),
  shouldPersistSession: (session: Session) => session.blocks.length > 0,
}));

let root: Root;

function renderHost(sessions: Session[] = []) {
  const store = new SessionStateStore(sessions);
  const args = {
    sessions,
    sessionState: store,
    sessionsRef: store.ref,
    setSessions: store.setState,
    sessionPaneProps: { onStop: vi.fn() },
    deliverHandback: vi.fn(),
    queueMonoSessionCompletionRef: { current: vi.fn(async () => {}) },
    windowClosing: { current: false },
    openingSessionIds: { current: new Set<string>() },
    writeHolds: { current: new Map<string, number>() },
    runtimeRestoreChecked: { current: new Set<string>() },
    sawInFlight: { current: false },
    tabsRef: { current: [] },
    inFlightSyncKey: { current: "closed" },
    ensureOpenSessionRef: { current: vi.fn(async () => null) },
    submitUserMessage: vi.fn(() => true),
    invalidateLoadedSession: vi.fn(),
    loadStoredSession: vi.fn(async () => null),
    deletedElsewhere: { current: new Set<string>() },
    onRemoveHistorySession: vi.fn(async () => true),
    windowRuns: new WindowModelRuns(),
    adoptedCutOff: { current: new Set<string>() },
    lastPersisted: { current: new Map<string, string>() },
  };
  function Tree() {
    useAppChatOwnership(args);
    return null;
  }
  act(() => root.render(<Tree />));
  const host = vi.mocked(useChatOwnership).mock.lastCall![2];
  return { args, host };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useAppChatOwnership", () => {
  it("flushes a closed chat before saving the remaining running turns and their key", async () => {
    const busy = newSession("cursor", "/repo");
    busy.blocks.push({ id: "u", role: "user", text: "hi" });
    busy.busy = true;
    const { args, host } = renderHost([busy]);
    args.runtimeRestoreChecked.current.add("closed");
    args.sawInFlight.current = true;
    const flush = vi.spyOn(chatState, "flushChatState");
    let saved!: () => void;
    vi.mocked(flushSessionWrites).mockReturnValueOnce(new Promise((done) => { saved = done; }));
    const release = host.released!("closed");
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(orchestrator.letGo).toHaveBeenCalledWith("closed");
    expect(disposeRuntime).toHaveBeenCalledWith("closed", false);
    expect(flushSessionWrites).toHaveBeenCalledWith("closed");
    expect(replaceInFlightSessions).not.toHaveBeenCalled();
    saved();
    await release;
    expect(args.runtimeRestoreChecked.current.has("closed")).toBe(false);
    expect(replaceInFlightSessions).toHaveBeenCalledWith([{ sessionId: busy.id, cwd: busy.cwd }]);
    expect(args.inFlightSyncKey.current).toBe(busy.id);
  });

  it("keeps a reopened runtime and leaves the final list to a quit in progress", async () => {
    const chat = newSession("cursor", "/repo");
    const { args, host } = renderHost([chat]);
    args.sawInFlight.current = true;
    await host.released!(chat.id);
    expect(disposeRuntime).not.toHaveBeenCalled();
    vi.mocked(isQuitSaving).mockReturnValueOnce(true);
    await host.released!("closed");
    expect(disposeRuntime).toHaveBeenCalledWith("closed", false);
    expect(replaceInFlightSessions).not.toHaveBeenCalled();
    expect(args.inFlightSyncKey.current).toBe("closed");
  });

  it("loads only held work and clears the opening mark even when the load fails", async () => {
    const { args, host } = renderHost();
    const changed = vi.spyOn(ownership, "heldChatsChanged");
    vi.mocked(workingRuntimeIds).mockReturnValue(["active"]);
    args.writeHolds.current.set("writing", 1);
    args.openingSessionIds.current.add("opening");
    expect([...host.running!()]).toEqual(["active", "opening", "writing"]);
    await host.load!("opening");
    await host.load!("idle");
    const open = args.ensureOpenSessionRef.current;
    expect(open).not.toHaveBeenCalled();
    open.mockImplementationOnce(async () => {
      args.openingSessionIds.current.add("active");
      throw new Error("read failed");
    });
    await expect(host.load!("active")).rejects.toThrow("read failed");
    expect(open).toHaveBeenCalledWith("active");
    expect(args.openingSessionIds.current.has("active")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("finishes another window's deletion of a previously saved chat during adoption", async () => {
    const chat = newSession("cursor", "/repo");
    chat.blocks.push({ id: "u", role: "user", text: "hi" });
    const { args, host } = renderHost([chat]);
    vi.spyOn(ownership, "adoptsChat").mockReturnValue(true);
    args.onRemoveHistorySession.mockImplementationOnce(async () => {
      expect(args.deletedElsewhere.current.has(chat.id)).toBe(true);
      return true;
    });
    await host.adopt(chat.id);
    expect(args.onRemoveHistorySession).toHaveBeenCalledWith(chat.id, "delete", true, "cli");
    expect(args.deletedElsewhere.current.has(chat.id)).toBe(false);
  });

  it("takes a message another window passed on and answers whether it was taken", async () => {
    const chat = newSession("cursor", "/repo");
    chat.blocks.push({ id: "u", role: "user", text: "hi", appRequestId: "old" });
    const { args, host } = renderHost([chat]);
    const send = (host.handlers as unknown as Record<string, (...sent: unknown[]) => Promise<boolean>>).onSend;
    const options = { appRequestId: "r1", followsUp: true };
    args.submitUserMessage.mockReturnValueOnce(Promise.resolve(true) as never);
    await expect(send(chat.id, "hello", [], options)).resolves.toBe(true);
    expect(args.submitUserMessage).toHaveBeenCalledWith(chat.id, "hello", [], options);

    args.submitUserMessage.mockReturnValueOnce(false);
    await expect(send(chat.id, "again", [], null)).resolves.toBe(false);
    args.submitUserMessage.mockReturnValueOnce(Promise.reject(new Error("no project")) as never);
    await expect(send(chat.id, "again", [], null)).resolves.toBe(false);
    expect(args.submitUserMessage).toHaveBeenCalledTimes(3);

    // The chat took this request already: yes, and nothing is sent twice.
    await expect(send(chat.id, "hi", [], { appRequestId: "old" })).resolves.toBe(true);
    // Only this window may rewind its chat or send its own turns' messages.
    await expect(send(chat.id, "edited", [], { resendEdited: true })).resolves.toBe(false);
    await expect(send(chat.id, 7, [], null)).resolves.toBe(false);
    expect(args.submitUserMessage).toHaveBeenCalledTimes(3);
  });
});
