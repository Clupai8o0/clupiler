// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadAutoHandoffTried,
  saveAutoHandoffTried,
  setContinueElsewhereAuto,
} from "../model/continueElsewhere";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { useFreshHandoff } from "./useFreshHandoff";

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: (harness: string) => harness === "claude",
}));

type Args = Parameters<typeof useFreshHandoff>[0];

function setup(extra: Partial<Session> = {}) {
  const chat: Session = {
    ...newSession("codex", "/project"),
    title: "Fix tabs",
    blocks: [{ id: "first", role: "user", text: "Check tab order" }],
    ...extra,
  };
  const store = new SessionStateStore([chat]);
  const launch = vi.fn<Args["launchQuickSessionRef"]["current"]>(async () => {});
  const args: Args = {
    sessions: store.snapshot(),
    sessionsRef: store.ref,
    setSessions: store.setState,
    operatorPolicyRef: { current: null },
    handoffStarting: { current: new Map<string, Promise<void>>() },
    turnGen: { current: new Map<string, number>() },
    moveHolds: { current: new Set<string>() },
    stopLimitedTurn: vi.fn(async () => null),
    holdQueue: vi.fn(),
    releaseQueue: vi.fn(),
    queueRuntime: () => undefined,
    onDeleteQueuedMessage: vi.fn(),
    launchQuickSessionRef: { current: launch },
    activeSessionIdRef: { current: chat.id },
    searchViewOpenRef: { current: false },
    inboxViewOpenRef: { current: false },
    notesViewOpenRef: { current: false },
    automationsViewOpenRef: { current: false },
    learnViewOpenRef: { current: false },
    runpodViewOpenRef: { current: false },
    playViewOpenRef: { current: false },
    enqueueHarnessEvent: vi.fn(),
    flushHarnessEvents: vi.fn(),
    ensureOpenSession: vi.fn(async () => chat),
    setSidebarTab: vi.fn(),
    onSelectHistorySession: vi.fn(async () => {}),
  };
  act(() => root.render(<Tree {...args} />));
  return { args, chat, store, launch };
}

let root: Root;
let result: ReturnType<typeof useFreshHandoff>;

function Tree(args: Args) {
  result = useFreshHandoff(args);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  setContinueElsewhereAuto(false);
  saveAutoHandoffTried(new Set());
  vi.unstubAllGlobals();
});

describe("useFreshHandoff", () => {
  it("moves a default-armed chat and clears the old reset schedule", async () => {
    const { chat, store, launch } = setup({
      usageLimit: { resetsAt: Date.now() + 60_000, resumeAtReset: true, armedByDefault: true },
    });
    await act(async () => setContinueElsewhereAuto(true));
    expect(launch).toHaveBeenCalledOnce();
    expect(store.session(chat.id)?.usageLimit).toBeUndefined();
    expect(store.session(chat.id)?.handedOffTo?.sessionId).toBe(launch.mock.calls[0][1]);
  });

  it("keeps the chat where it is when the person chose to wait", async () => {
    const { chat, launch } = setup({ usageLimit: { resumeAtReset: true } });
    await act(async () => setContinueElsewhereAuto(true));
    expect(launch).not.toHaveBeenCalled();
    expect(result.autoHandoffTried.current.has(chat.id)).toBe(false);
  });

  it("links one new chat and pauses follow-ups added during the switch", async () => {
    const queued = { id: "q1", text: "Check keyboard navigation", attachments: [] };
    const later = { id: "q2", text: "Check the menu", attachments: [] };
    const { args, chat, store, launch } = setup({
      worktreeCwd: "/checkout",
      queuedMessages: [queued],
    });
    let finish!: () => void;
    launch.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const target = { harness: "claude", model: "chosen" } as const;
    act(() => {
      void result.onFreshHandoff(chat.id, false, target);
      void result.onFreshHandoff(chat.id, false, target);
    });

    expect(result.freshHandoffControls.preparingId).toBe(chat.id);
    expect(launch).toHaveBeenCalledTimes(1);
    const [request, id] = launch.mock.calls[0];
    expect(args.holdQueue).toHaveBeenCalledWith(chat.id, "handoff", id);
    expect(args.releaseQueue).not.toHaveBeenCalled();
    expect(request).toMatchObject({
      ...target,
      worktreeCwd: "/checkout",
      prompt: expect.stringContaining(queued.text),
      sessionPatch: { handedOffFrom: { sessionId: chat.id, reason: "switch" } },
    });

    store.setState([{ ...chat, queuedMessages: [queued, later] }]);
    await act(async () => {
      const pending = args.handoffStarting.current.get(chat.id);
      finish();
      await pending;
    });
    expect(store.session(chat.id)).toMatchObject({
      handedOffTo: { sessionId: id, reason: "switch" },
      queuedMessages: [later],
      queueStatus: "paused",
    });
    expect(args.releaseQueue).toHaveBeenCalledWith(chat.id, "handoff", id);
    expect(args.handoffStarting.current.size).toBe(0);
    expect(result.freshHandoffControls.preparingId).toBeNull();
  });

  it("remembers both ends of an automatic move and keeps a hidden chat in the background", async () => {
    const { args, chat, launch } = setup({ usageLimit: {} });
    args.searchViewOpenRef.current = true;
    await act(async () => setContinueElsewhereAuto(true));

    expect(launch).toHaveBeenCalledTimes(1);
    const [request, id] = launch.mock.calls[0];
    expect(request).toMatchObject({ harness: "claude", reveal: false });
    expect(result.autoHandoffTried.current).toEqual(new Set([chat.id, id]));
    expect(loadAutoHandoffTried()).toEqual(result.autoHandoffTried.current);
  });

  it("leaves an explicit continuation ahead of an automatic move at a limit", async () => {
    const { chat, launch } = setup({ usageLimit: {} });
    result.pendingContinue.current.set(chat.id, { harness: "claude", model: "chosen" });
    await act(async () => setContinueElsewhereAuto(true));
    expect(launch).not.toHaveBeenCalled();
    expect(result.autoHandoffTried.current.has(chat.id)).toBe(false);
  });
});
