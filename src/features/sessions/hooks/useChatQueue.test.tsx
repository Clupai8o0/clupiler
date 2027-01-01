// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { resetChatOwnership } from "../owner/chatOwnership";
import { watchChat } from "../owner/testing/watchChat";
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
  resetChatOwnership();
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

  it.each([
    [{ type: "queue.remove", id: "q" }, "onDeleteQueuedMessage", ["q"]],
    [{ type: "queue.edit", id: "q", text: "fixed" }, "onEditQueuedMessage", ["q", "fixed"]],
    [{ type: "queue.sendNow", id: "q", wait: true }, "onSteerQueuedMessage", ["q", true]],
    [{ type: "queue.move", id: "q", index: "up" }, "onMoveQueuedMessage", ["q", "up"]],
  ] as const)("passes the phone's %s to the window with the queue", async (command, name, args) => {
    const chat = renderQueue({ queuedMessages: undefined });
    const action = await watchChat(chat.id, {
      ...chat.session, busy: true, queuedMessages: [{ id: "q", text: "waiting", attachments: [] }],
    });
    const dispatch = () => chat.dispatchWindowQueue(chat.session, command);
    await expect(dispatch()).resolves.toEqual({ accepted: true });
    expect(action).toHaveBeenCalledExactlyOnceWith(chat.id, { name, args, expectedPaths: { cwd: chat.session.cwd } });
    expect(runtimeFor(chat.id)).toBeUndefined();
    action.mockResolvedValueOnce(false);
    await expect(dispatch()).resolves.toMatchObject({ accepted: false });
    action.mockRejectedValueOnce("That chat moved.");
    await expect(dispatch()).resolves.toEqual({ accepted: false, error: "That chat moved." });
  });

  it("checks the owner's edit lock and already queued phone messages", async () => {
    const chat = renderQueue({ queuedMessages: undefined });
    const message = { id: "q", text: "waiting", attachments: [] };
    const action = await watchChat(chat.id, {
      ...chat.session, editingQueuedMessageId: "q", queuedMessages: [message],
    });
    const receipt = await chat.dispatchWindowQueue(chat.session, { type: "queue.remove", id: "q" });
    expect(receipt).toEqual({ accepted: false, error: "This message is being edited on the Mac" });
    await expect(chat.dispatchWindowQueue(chat.session, { type: "send", message })).resolves.toEqual({ accepted: true });
    expect(chat.submitUserMessage).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    await chat.dispatchWindowQueue(chat.session, { type: "send", message: { ...message, id: "new" } });
    expect(action).toHaveBeenCalledExactlyOnceWith(chat.id, {
      name: "onSend", args: ["waiting", [], expect.objectContaining({ appRequestId: "new", followsUp: true, followUpBehavior: "queue" })],
      expectedPaths: { cwd: chat.session.cwd },
    });
    expect(chat.submitUserMessage).not.toHaveBeenCalled();
    expect(runtimeFor(chat.id)).toBeUndefined();
  });

  it("does not trust a stale queue or start a runtime without an owner's copy", async () => {
    const chat = renderQueue();
    const action = await watchChat(chat.id);
    const result = chat.dispatchWindowQueue(chat.session, { type: "queue.remove", id: "one" });
    await vi.advanceTimersByTimeAsync(2100);
    await expect(result).resolves.toMatchObject({ accepted: false, error: expect.stringContaining("has not answered yet") });
    expect(action).not.toHaveBeenCalled();
    expect(runtimeFor(chat.id)).toBeUndefined();
  });

  it("does not move a message when the owner lost its worktree", async () => {
    const chat = renderQueue();
    const action = await watchChat(chat.id, { ...chat.session, worktreeRemoved: true });
    const result = await chat.dispatchWindowQueue(chat.session, { type: "queue.move", id: "one", index: "up" });
    expect(result.accepted).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it("passes the hub's verified folder to the owner for a send even without a copy", async () => {
    const chat = renderQueue();
    const action = await watchChat(chat.id);
    const paths = { cwd: chat.session.cwd, worktreeCwd: "/work/changed" };
    const message = { id: "new", text: "Hello", attachments: [] };
    const result = chat.dispatchWindowQueue(chat.session, { type: "send", message }, paths);
    await vi.advanceTimersByTimeAsync(2100);
    await expect(result).resolves.toEqual({ accepted: true });
    expect(action).toHaveBeenCalledWith(chat.id, expect.objectContaining({ name: "onSend", expectedPaths: paths }));
    action.publish({ ...chat.session, ...paths, queuedMessages: [message] });
    await chat.dispatchWindowQueue(chat.session, { type: "queue.remove", id: "new" }, paths);
    expect(action).toHaveBeenLastCalledWith(chat.id, { name: "onDeleteQueuedMessage", args: ["new"], expectedPaths: paths });
  });

  it("tells the phone to look before sending again when the owner answers late", async () => {
    const chat = renderQueue();
    const action = await watchChat(chat.id);
    const message = { id: "new", text: "Hello", attachments: [] };
    action.mockRejectedValueOnce(new Error("The other window is still working on this. It may still go through."));
    const late = chat.dispatchWindowQueue(chat.session, { type: "send", message }, { cwd: chat.session.cwd });
    await vi.advanceTimersByTimeAsync(2100);
    expect(await late).toEqual({
      accepted: false,
      error: expect.stringContaining("check the chat before sending it again"),
    });
    // An owner that could not be reached did not take it: sending again is safe.
    action.mockRejectedValueOnce(new Error("The window that runs this chat did not answer."));
    const lost = chat.dispatchWindowQueue(chat.session, { type: "send", message }, { cwd: chat.session.cwd });
    await vi.advanceTimersByTimeAsync(2100);
    expect(await lost).toEqual({ accepted: false, error: expect.stringContaining("Try again") });
  });

  it("does not relay a pending send after the phone hub shuts down", async () => {
    const chat = renderQueue();
    const action = await watchChat(chat.id);
    const controller = new AbortController();
    const message = { id: "new", text: "Hello", attachments: [] };
    const result = chat.dispatchWindowQueue(chat.session, { type: "send", message }, { cwd: chat.session.cwd }, controller.signal);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2100);
    await expect(result).resolves.toMatchObject({ accepted: false });
    expect(action).not.toHaveBeenCalled();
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
