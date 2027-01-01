// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as harness from "../../../integrations/harness";
import { APP_QUIT_CUT_OFF, CONTINUE_PROMPT, markTurnInterrupted } from "../model/inFlight";
import { newSession, type Session } from "../model/session";
import * as ownership from "../owner/chatOwnership";
import { resetRuntimes, runtimeFor, saveRuntimeState, type AppTurnHooks } from "./appRuntimes";
import type { Submit } from "./chatTurns";
import { useCutOffTurns, useRestoreCutOffTurns } from "./useCutOffTurns";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.spyOn(harness, "isLiveHarness").mockReturnValue(true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  resetRuntimes();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function runtimeHooks(): AppTurnHooks {
  return {
    startTurn: vi.fn(),
    steerTurn: vi.fn(),
    cancelTurn: vi.fn(),
    killTurn: vi.fn(),
    respondApproval: vi.fn(),
    respondQuestion: vi.fn(),
    changed: vi.fn(),
  };
}

function interrupted() {
  return markTurnInterrupted({
    ...newSession("codex", "/project"),
    providerSessionId: "provider",
    busy: true,
  });
}

function mount(session: Session) {
  const sessionsRef = { current: [session] };
  const adoptedCutOff = { current: new Set<string>() };
  const continueRefused = { current: new Set<string>() };
  const submitSession = vi.fn<Submit>().mockReturnValue(true);
  const setQueueDispatchVersion = vi.fn();
  const setSessions = vi.fn();
  let checked!: Set<string>;
  function Tree() {
    const sessions = sessionsRef.current;
    useCutOffTurns({
      sessions,
      sessionsRef,
      adoptedCutOff,
      continueRefused,
      submitSession,
      setQueueDispatchVersion,
      workspaceNavigation: {
        selectWorkspace: vi.fn(),
        selectProject: vi.fn(),
        cancel: vi.fn(),
        isSwitching: () => false,
        pending: null,
        error: null,
        revision: 0,
      },
    });
    checked = useRestoreCutOffTurns({ sessions, sessionsRef, setSessions, runtimeHooks })
      .runtimeRestoreChecked.current;
    return null;
  }
  const render = () => act(() => root.render(<Tree />));
  render();
  return {
    sessionsRef, adoptedCutOff, continueRefused, submitSession, setQueueDispatchVersion,
    setSessions, checked, render,
  };
}

describe("useCutOffTurns", () => {
  it("defers Continue and records a refusal after preparation so follow-ups can run", async () => {
    const session = interrupted();
    const app = mount(session);
    expect(app.submitSession).not.toHaveBeenCalled();
    app.submitSession.mockResolvedValueOnce(false);
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(app.submitSession).toHaveBeenCalledWith(session.id, CONTINUE_PROMPT, [], {
      continuation: true,
    });
    expect(app.continueRefused.current.has(session.id)).toBe(true);
    expect(app.setQueueDispatchVersion).toHaveBeenCalledOnce();
  });

  it("rechecks adoption before the deferred send", () => {
    const session = interrupted();
    const app = mount(session);
    app.adoptedCutOff.current.add(session.id);
    act(() => { vi.runAllTimers(); });
    expect(app.submitSession).not.toHaveBeenCalled();
    expect(app.continueRefused.current.size).toBe(0);
  });
});

describe("useRestoreCutOffTurns", () => {
  it("restores an interrupted compaction without continuing the old prompt", () => {
    const session = interrupted();
    saveRuntimeState({
      sessionId: session.id,
      phase: "running",
      turn: {
        seq: 1, startedAt: Date.now(), compaction: true,
        request: { id: "compact", text: "", attachments: [] },
      },
      queue: [],
      queuePaused: false,
    });
    const app = mount(session);
    expect(runtimeFor(session.id)?.snapshot().phase).toBe("interrupted");
    expect(app.sessionsRef.current[0].blocks).toMatchObject([{ text: APP_QUIT_CUT_OFF }]);
    expect(app.setSessions).toHaveBeenCalledWith(app.sessionsRef.current);
    act(() => { vi.runAllTimers(); });
    expect(app.submitSession).not.toHaveBeenCalled();
  });

  it("leaves another window's chat unchecked until ownership changes", () => {
    const viewed = vi.spyOn(ownership, "viewsChat").mockReturnValue(true);
    const session = newSession("codex", "/project");
    session.queuedMessages = [{ id: "next", text: "later", attachments: [] }];
    const app = mount(session);
    expect(app.checked.has(session.id)).toBe(false);
    expect(runtimeFor(session.id)).toBeUndefined();
    viewed.mockReturnValue(false);
    app.sessionsRef.current = [session];
    app.render();
    expect(app.checked.has(session.id)).toBe(true);
    expect(runtimeFor(session.id)?.unsent()).toEqual(session.queuedMessages);
  });
});
