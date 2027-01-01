// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { writeInOwner } from "../../sessions/owner/viewedChat";
import { resetChatOwnership } from "../../sessions/owner/chatOwnership";
import { watchChats } from "../../sessions/owner/testing/watchChats";
import type { AppTurnHooks } from "../../sessions/runtime/appRuntimes";
import { useMonoReports, useMonoWrites } from "./useMonoReports";

const { chatRuntime } = vi.hoisted(() => ({ chatRuntime: vi.fn() }));
vi.mock("../../sessions/runtime/chatTurns", () => ({
  chatRuntime,
  runtimeEligible: () => false,
}));
vi.mock("../../sessions/runtime/appRuntimes", () => ({ adoptWindowQueue: vi.fn() }));
vi.mock("../../sessions/owner/viewedChat", () => ({
  writeInOwner: vi.fn(async () => "here"),
}));
vi.mock("../../sessions/owner/chatOwnershipTauri", () => ({
  runsInAnotherWindow: async () => false,
}));
vi.mock("../model/mono", () => ({ isMonoSession: (id: string) => id === "mono" }));

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  resetChatOwnership();
  act(() => root.unmount());
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function renderMono(extra: Partial<Session> = {}) {
  const mono = { ...newSession("codex", "/repo"), id: "mono", ...extra };
  const store = new SessionStateStore([mono]);
  const writes = {
    sessionsRef: store.ref,
    setSessions: store.setState,
    persistSession: vi.fn(),
  };
  const reports = {
    sessionsRef: store.ref,
    setSessions: store.setState,
    removingSessionIds: { current: new Set<string>() },
    ensureOpenSession: vi.fn(async (id: string) => store.session(id) ?? null),
    unreadOpens: { current: new Set<string>() },
    runtimeHooks: vi.fn<() => AppTurnHooks>(),
    turnGen: { current: new Map([[mono.id, 1]]) },
  };
  let blocks!: ReturnType<typeof useMonoWrites>;
  let completion!: ReturnType<typeof useMonoReports>;
  function Tree() {
    blocks = useMonoWrites(writes);
    completion = useMonoReports({ ...reports, sessions: store.snapshot() });
    return null;
  }
  const render = () => act(() => root.render(<Tree />));
  render();
  return { ...blocks, ...completion, writes, reports, mono, store, render };
}

describe("useMonoWrites", () => {
  it("skips habit reports and approval changes in a watched Mono", async () => {
    const approval: Block = { id: "a", role: "approval", text: "Run?", approval: { requestId: 1 } };
    const { appendToMono, decideMonoBlock, mono, store, writes } = renderMono({ blocks: [approval] });
    await watchChats(mono);
    const then = vi.fn();
    appendToMono(mono.id, { id: "r", role: "assistant", text: "Done" }, then);
    decideMonoBlock(mono.id, approval.id, "cancelled");
    expect(store.session(mono.id)).toBe(mono);
    expect(writes.persistSession).not.toHaveBeenCalled();
    expect(then).not.toHaveBeenCalled();
  });

  it("appends to the latest chat after streaming ends and calls back with the saved chat", async () => {
    vi.useFakeTimers();
    const { appendToMono, mono, store, writes } = renderMono({ busy: true });
    const block: Block = { id: "report", role: "assistant", text: "Habit finished" };
    const then = vi.fn();
    act(() => appendToMono(mono.id, block, then));
    expect(writes.persistSession).not.toHaveBeenCalled();
    expect(then).not.toHaveBeenCalled();
    const reply: Block = { id: "reply", role: "assistant", text: "Just finished" };
    store.setState([{ ...mono, busy: false, blocks: [reply] }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(store.session(mono.id)?.blocks).toEqual([reply, block]);
    expect(writes.persistSession).toHaveBeenCalledWith(store.session(mono.id));
    expect(then).toHaveBeenCalledWith(store.session(mono.id));
  });

  it("decides only the requested approval through the ref held by onApproval", () => {
    const first: Block = {
      id: "a", role: "approval", text: "Run?", approval: { requestId: 1 },
    };
    const second = { ...first, id: "b", approval: { requestId: 2 } };
    const { decideMonoBlockRef, mono, store, writes } = renderMono({ blocks: [first, second] });
    act(() => decideMonoBlockRef.current(mono.id, second.id, "deny"));
    expect(store.session(mono.id)?.blocks).toEqual([
      first, { ...second, approval: { requestId: 2, decided: "deny" } },
    ]);
    expect(writes.persistSession).toHaveBeenCalledWith(store.session(mono.id));
  });
});

describe("useMonoReports", () => {
  it("holds a settled batch until the launching turn ends, then queues it once", async () => {
    const { monoCompletionBatches, mono, store, render } = renderMono({ busy: true });
    const settle = monoCompletionBatches.current!.watch({ monoId: mono.id, turn: 1 }, "request");
    settle({
      sessionId: "worker",
      project: mono.cwd,
      title: "Worker",
      status: "completed",
      originalPrompt: "Check changes",
      result: "Passed",
      truncated: false,
    });
    store.setState([{ ...mono }]);
    render();
    expect(writeInOwner).not.toHaveBeenCalled();
    store.setState([{ ...mono, busy: false }]);
    render();
    await vi.waitFor(() => {
      expect(store.session(mono.id)?.queuedMessages).toMatchObject([{
        id: "mono-completion-request",
        monoSessionCompletion: { sessionId: "worker", status: "completed" },
      }]);
    });
    render();
    expect(writeInOwner).toHaveBeenCalledTimes(1);
  });

  it("retries through the owner using the latest report and preserves habit limits", async () => {
    vi.useFakeTimers();
    const habitTurn = { runtimeMode: "supervised" as const, clientOnly: true };
    const { queueMonoSessionCompletionRef, mono, reports } = renderMono({ habitTurn });
    const dispatch = vi.fn();
    chatRuntime.mockReturnValue({ dispatch });
    vi.mocked(writeInOwner).mockResolvedValueOnce("later");
    let message = { id: "report", text: "Both results", attachments: [] };
    await act(async () => queueMonoSessionCompletionRef.current(mono.id, message, () => message));
    expect(reports.ensureOpenSession).not.toHaveBeenCalled();
    message = { ...message, text: "One result" };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(dispatch).toHaveBeenCalledWith({
      type: "report", message: { ...message, habitTurn }, atLimit: false,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
