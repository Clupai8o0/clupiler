// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { resetRuntimes, runtimeFor, type AppTurnHooks } from "../runtime/appRuntimes";
import type { Submit, SubmitOptions } from "../runtime/chatTurns";
import { useChatQueue, useQueueHolds, useResumeQueue } from "./useChatQueue";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  resetRuntimes();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderQueue(extra: Partial<Session> = {}, windowOnly = false) {
  const session: Session = {
    ...newSession("codex", "/project"),
    queuedMessages: [{ id: "one", text: "first", attachments: [] }],
    queueStatus: "paused",
    ...extra,
  };
  const sessionState = new SessionStateStore([session]);
  const startTurn = vi.fn<AppTurnHooks["startTurn"]>().mockResolvedValue({ status: "completed" });
  const runtimeHooks = (): AppTurnHooks => ({
    startTurn,
    steerTurn: vi.fn(),
    cancelTurn: vi.fn(),
    killTurn: vi.fn(),
    respondApproval: vi.fn(),
    respondQuestion: vi.fn(),
    changed: vi.fn(),
  });
  const runtimeSubmitOptions = { current: new Map<string, SubmitOptions>() };
  const submitUserMessage = vi.fn<Submit>().mockReturnValue(true);
  const mergingBack = { current: new Set<string>() };
  const state = { sessionsRef: sessionState.ref, setSessions: sessionState.setState };
  let actions!: ReturnType<typeof useChatQueue> &
    ReturnType<typeof useResumeQueue> & ReturnType<typeof useQueueHolds>;

  function Tree() {
    const queue = useChatQueue({
      ...state,
      sessions: sessionState.snapshot(),
      sessionState,
      queueDispatchVersion: 0,
      continueRefused: { current: new Set() },
      mergingBack,
      runtimeHooks,
      runtimeSubmitOptions,
      submitUserMessage,
    });
    const queueRuntime = windowOnly ? () => undefined : queue.queueRuntime;
    const resume = useResumeQueue({ queueRuntime });
    const holds = useQueueHolds({ ...state, queueRuntime });
    actions = { ...queue, ...resume, ...holds };
    return null;
  }

  act(() => root.render(<Tree />));
  return {
    ...actions,
    id: session.id,
    session,
    sessionState,
    startTurn,
    runtimeSubmitOptions,
    submitUserMessage,
    mergingBack,
  };
}

describe("useChatQueue", () => {
  it("waits until later effects have run before starting the queued turn", async () => {
    const chat = renderQueue({ queueStatus: "active" });
    expect(runtimeFor(chat.id)).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(chat.startTurn).toHaveBeenCalledOnce();
    expect(chat.startTurn.mock.calls[0][1].id).toBe("one");
  });

  it("checks again for a merge before the zero-delay timer adopts the queue", () => {
    const chat = renderQueue({ queueStatus: "active" });
    chat.mergingBack.current.add(chat.id);
    act(() => vi.advanceTimersByTime(0));
    expect(runtimeFor(chat.id)).toBeUndefined();
    expect(chat.startTurn).not.toHaveBeenCalled();
  });

  it("unlocks an edited row and settles its cancellation only once", async () => {
    const chat = renderQueue();
    const onSettled = vi.fn();
    chat.runtimeSubmitOptions.current.set("one", { onSettled });
    chat.onQueuedMessageEditingChange(chat.id, "one");
    const runtime = runtimeFor(chat.id)!;
    expect(runtime.snapshot().editingId).toBe("one");
    expect(await chat.onEditQueuedMessage(chat.id, "one", "changed")).toBe(true);
    expect(runtime.snapshot().editingId).toBeUndefined();
    expect(runtime.snapshot().queue[0].text).toBe("changed");
    chat.onDeleteQueuedMessage(chat.id, "one");
    chat.onDeleteQueuedMessage(chat.id, "one");
    expect(runtime.snapshot().queue).toEqual([]);
    expect(chat.runtimeSubmitOptions.current.has("one")).toBe(false);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith({ status: "cancelled", text: "" });
  });

  it("rejects a stale phone request and acknowledges a duplicate without sending", async () => {
    const chat = renderQueue();
    const message = chat.session.queuedMessages![0];
    const command = { type: "send", message } as const;
    expect(await chat.dispatchWindowQueue({ ...chat.session }, command)).toMatchObject({ accepted: false });
    expect(await chat.dispatchWindowQueue(chat.session, command)).toEqual({ accepted: true });
    expect(chat.submitUserMessage).not.toHaveBeenCalled();
  });
});

describe("useResumeQueue", () => {
  it("resumes a paused window queue through its new runtime", () => {
    const chat = renderQueue();
    chat.onResumeQueue(chat.id);
    expect(chat.startTurn).toHaveBeenCalledOnce();
    expect(runtimeFor(chat.id)?.snapshot().holds).toEqual([]);
  });

  it("keeps a continuation's hold when the user resumes", () => {
    const chat = renderQueue();
    chat.holdQueue(chat.id, "continue", "pick");
    chat.onResumeQueue(chat.id);
    expect(chat.startTurn).not.toHaveBeenCalled();
    expect(runtimeFor(chat.id)?.snapshot().holds).toMatchObject([{ owner: "continue", key: "pick" }]);
  });
});

describe("useQueueHolds", () => {
  it("releases only the matching runtime hold", () => {
    const chat = renderQueue();
    chat.holdQueue(chat.id, "handoff", "next");
    chat.holdQueue(chat.id, "handoff", "next");
    chat.releaseQueue(chat.id, "handoff", "old");
    const runtime = runtimeFor(chat.id)!;
    expect(runtime.snapshot().holds.filter(h => h.owner === "handoff")).toHaveLength(1);
    chat.releaseQueue(chat.id, "handoff", "next");
    expect(runtime.snapshot().holds.some(h => h.owner === "handoff")).toBe(false);
    expect(chat.startTurn).not.toHaveBeenCalled();
  });

  it("keeps window holds in the session and drops the field after the last release", () => {
    const chat = renderQueue({}, true);
    chat.holdQueue(chat.id, "continue", "pick");
    const held = chat.sessionState.snapshot();
    expect(held[0].queueHolds).toMatchObject([{ owner: "continue", key: "pick", ids: ["one"] }]);
    chat.holdQueue(chat.id, "continue", "pick");
    chat.releaseQueue(chat.id, "handoff", "pick");
    expect(chat.sessionState.snapshot()).toBe(held);
    chat.releaseQueue(chat.id, "continue", "pick");
    expect(chat.sessionState.ref.current[0]).not.toHaveProperty("queueHolds");
    expect(chat.sessionState.session(chat.id)).toBe(chat.sessionState.ref.current[0]);
  });
});
