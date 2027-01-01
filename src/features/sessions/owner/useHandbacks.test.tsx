// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSession, upsertSession } from "../data/sessionStore";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { claimOpenChats } from "./chatOwnershipTauri";
import { resetChatOwnership } from "./chatOwnership";
import { watchChats } from "./testing/watchChats";
import { useHandbacks } from "./useHandbacks";

vi.mock("./chatOwnershipTauri", () => ({
  claimOpenChats: vi.fn(async () => new Set<string>()),
  runsInAnotherWindow: async () => false,
}));
vi.mock("../data/sessionStore", () => ({
  getSession: vi.fn(),
  upsertSession: vi.fn(),
}));
vi.mock("../../messages/model/sendCandidates", () => ({
  recordHandbackMessage: vi.fn(),
}));
vi.mock("../model/turnHistory", () => ({
  listSessionTurns: async () => [
    { startedAt: 999, additions: 200, active: false },
    { startedAt: 1001, additions: 151, active: false },
  ],
}));

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  resetChatOwnership();
  act(() => root.unmount());
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function renderHandbacks(sessions: Session[]) {
  const store = new SessionStateStore(sessions);
  const args = {
    sessionsRef: store.ref,
    setSessions: store.setState,
    persistSession: vi.fn(),
    loadedSessionCache: { current: new Map<string, Session>() },
    openingSessionIds: { current: new Set<string>() },
    invalidateLoadedSession: vi.fn(),
    submitSessionRef: { current: vi.fn(() => true) },
  };
  let result!: ReturnType<typeof useHandbacks>;
  function Tree() {
    result = useHandbacks(args);
    return null;
  }
  act(() => root.render(<Tree />));
  return { ...result, args, store };
}

describe("useHandbacks", () => {
  it("leaves handoff counters, nudge answers and sends to the lead's window", async () => {
    const lead = { ...newSession("codex", "/repo"), lead: { since: 1000 } };
    const answered = { ...lead, id: "answered", lead: { since: 1000, nudgedAt: 1500 } };
    const { markLeadHandoffRef, checkLeadNudgeRef, store, args } = renderHandbacks([lead, answered]);
    await watchChats(lead, answered);
    await checkLeadNudgeRef.current(lead.id);
    await checkLeadNudgeRef.current(answered.id);
    markLeadHandoffRef.current(lead.id);
    expect(store.snapshot()).toEqual([lead, answered]);
    expect(args.persistSession).not.toHaveBeenCalled();
    expect(args.submitSessionRef.current).not.toHaveBeenCalled();
  });

  it("waits for a busy lead and posts one card for the worker's turn", async () => {
    vi.useFakeTimers();
    const lead = newSession("codex", "/repo");
    const worker = { ...newSession("claude", "/repo"), startedBy: lead.id };
    const { postHandbackRef, store, args } = renderHandbacks([{ ...lead, busy: true }]);
    await act(async () => {
      postHandbackRef.current(worker, "stopped");
      postHandbackRef.current(worker, "failed");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(args.persistSession).not.toHaveBeenCalled();
    store.setState([lead]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(store.session(lead.id)?.blocks).toMatchObject([
      { role: "system", handback: { workerId: worker.id, outcome: "stopped" } },
    ]);
    expect(args.persistSession).toHaveBeenCalledTimes(1);
    expect(args.persistSession).toHaveBeenCalledWith(store.session(lead.id));
  });

  it("holds a closed lead through its save and invalidates the cached chat", async () => {
    const lead = newSession("codex", "/repo");
    const { postHandbackRef, writeHolds, args } = renderHandbacks([]);
    args.loadedSessionCache.current.set(lead.id, lead);
    vi.mocked(getSession).mockResolvedValueOnce(lead);
    let finish!: () => void;
    const saving = new Promise<null>((resolve) => { finish = () => resolve(null); });
    vi.mocked(upsertSession).mockReturnValueOnce(saving);
    await act(async () => {
      postHandbackRef.current({ ...newSession("claude", "/repo"), startedBy: lead.id });
    });
    expect(claimOpenChats).toHaveBeenCalledWith([lead.id]);
    expect(args.loadedSessionCache.current.has(lead.id)).toBe(false);
    expect(writeHolds.current.get(lead.id)).toBe(1);
    expect(vi.mocked(upsertSession).mock.calls[0][0].blocks[0].handback?.outcome).toBe("done");
    expect(args.invalidateLoadedSession).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(args.invalidateLoadedSession).toHaveBeenCalledWith(lead.id);
    expect(writeHolds.current.has(lead.id)).toBe(false);
  });

  it("counts only lines after handoff, nudges once and records the answer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const lead = newSession("codex", "/repo");
    const { markLeadHandoffRef, checkLeadNudgeRef, store, args } = renderHandbacks([lead]);
    act(() => markLeadHandoffRef.current(lead.id));
    vi.setSystemTime(2_000);
    await act(async () => checkLeadNudgeRef.current(lead.id));
    expect(args.submitSessionRef.current).toHaveBeenCalledWith(
      lead.id, expect.stringContaining("151 lines"), [], { continuation: true },
    );
    const nudged = store.session(lead.id)!;
    expect(nudged.lead).toMatchObject({ handoffAt: 1_000, nudgeLines: 151 });
    store.setState([{
      ...nudged,
      blocks: [{ id: "reply", role: "assistant", text: "Reason: Tightly coupled change" }],
    }]);
    await act(async () => checkLeadNudgeRef.current(lead.id));
    expect(store.session(lead.id)?.lead?.reason).toBe("Tightly coupled change");
    expect(store.session(lead.id)?.blocks[1].text).toContain("Reason: Tightly coupled change");
    expect(args.submitSessionRef.current).toHaveBeenCalledTimes(1);
  });
});
