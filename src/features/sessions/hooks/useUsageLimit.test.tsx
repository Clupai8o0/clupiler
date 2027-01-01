// @vitest-environment happy-dom
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as harnessUsage from "../../providers/model/harnessUsage";
import { idleRateLimits } from "../../providers/model/rateLimits";
import * as rateLimits from "../../providers/model/rateLimitsFetch";
import { createArmedResumeStore } from "../data/armedResumes";
import { loadAutoHandoffTried, setContinueElsewhereAuto } from "../model/continueElsewhere";
import { CONTINUE_PROMPT } from "../model/inFlight";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { USAGE_LIMIT_RESUME_GRACE_MS } from "../model/usageLimit";
import { ARMED_RESUMES_KEY } from "../model/usageLimitResume";
import type { Submit } from "../runtime/chatTurns";
import {
  useStopLimitedTurn,
  useUsageLimit,
  useUsageLimitEffects,
  useUsageLimitNotice,
  useUsageLimitQueue,
  useUsageLimitState,
} from "./useUsageLimit";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  mockWindows("main");
  localStorage.clear();
  vi.spyOn(harnessUsage, "recordHarnessLimit").mockImplementation(() => {});
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  clearMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderLimit(extra: Partial<Session> = {}) {
  const session: Session = {
    ...newSession("codex", "/project"),
    usageLimit: { resetsAt: Date.now() + 60_000 },
    ...extra,
  };
  const { id } = session;
  const store = new SessionStateStore([session]);
  const state = { sessionsRef: store.ref, setSessions: store.setState };
  const moveHolds = { current: new Set<string>() };
  const movingChats = { current: new Set<string>() };
  const stoppingToMove = { current: false };
  const autoHandoffTried = { current: new Set<string>() };
  const handoffStarting = { current: new Map<string, Promise<void>>() };
  const submitSession = vi.fn<Submit>().mockReturnValue(true);
  const queueRuntime = vi.fn(() => undefined);
  const onStop = vi.fn();
  const ensureOpenSession = vi.fn<(id: string) => Promise<Session | null>>();
  const enqueueHarnessEvent = vi.fn();
  const flushHarnessEvents = vi.fn();
  const loadedSessionCache = { current: new Map<string, Session>() };
  const openingSessionIds = { current: new Set<string>() };
  let actions!: ReturnType<typeof useUsageLimitState> &
    ReturnType<typeof useUsageLimitQueue> & ReturnType<typeof useUsageLimitNotice> &
    ReturnType<typeof useUsageLimit> & ReturnType<typeof useStopLimitedTurn> &
    ReturnType<typeof useUsageLimitEffects>;

  function Tree() {
    const sessions = store.snapshot();
    const refs = useUsageLimitState({ sessions });
    const queue = useUsageLimitQueue({ moveHolds });
    const notice = useUsageLimitNotice(state);
    const resume = useUsageLimit({
      ...state,
      ...refs,
      ...notice,
      tabsRef: { current: [] },
      openSessionIds: () => new Set(),
      handoffStarting,
      queueRuntime,
      submitSession,
      late: () => ({ autoHandoffTried }),
    });
    const stop = useStopLimitedTurn({
      sessionsRef: store.ref,
      queuePausedByUser: queue.queuePausedByUser,
      movingChats,
      stoppingToMove,
      onStopRef: { current: onStop },
      moveHolds,
    });
    const effects = useUsageLimitEffects({
      ...state,
      ...refs,
      ...queue,
      ...resume,
      ...stop,
      sessions,
      enqueueHarnessEvent,
      flushHarnessEvents,
      moveHolds,
      loadedSessionCache,
      ensureOpenSession,
      openingSessionIds,
    });
    actions = { ...refs, ...queue, ...notice, ...resume, ...stop, ...effects };
    return null;
  }

  const render = () => act(() => root.render(<Tree />));
  render();
  return {
    ...actions,
    id,
    session,
    store,
    render,
    moveHolds,
    movingChats,
    stoppingToMove,
    autoHandoffTried,
    handoffStarting,
    submitSession,
    queueRuntime,
    onStop,
    ensureOpenSession,
    enqueueHarnessEvent,
    flushHarnessEvents,
  };
}

describe("useUsageLimitState", () => {
  it("does not record a restored limit as a new encounter", () => {
    const chat = renderLimit();
    chat.store.setState([{ ...chat.session }]);
    chat.render();
    expect(harnessUsage.recordHarnessLimit).not.toHaveBeenCalled();
  });

  it("records the transition from unlimited to limited only once", () => {
    const chat = renderLimit({ usageLimit: undefined });
    const limited = { ...chat.session, usageLimit: { resetsAt: Date.now() } };
    chat.store.setState([limited]);
    chat.render();
    chat.store.setState([{ ...limited }]);
    chat.render();
    expect(harnessUsage.recordHarnessLimit).toHaveBeenCalledExactlyOnceWith("codex");
  });
});

describe("useUsageLimitQueue", () => {
  it("recognizes a pause that predates the usage limit", () => {
    const chat = renderLimit({ queueStatus: "paused" });
    expect(chat.queuePausedByUser(chat.session)).toBe(false);
    expect(chat.queuePausedByUser({ ...chat.session, usageLimit: { queueWasPaused: true } })).toBe(true);
  });

  it("excludes the pause taken for a move", () => {
    const chat = renderLimit({ queueStatus: "paused", usageLimit: undefined });
    expect(chat.queuePausedByUser(chat.session)).toBe(true);
    chat.moveHolds.current.add(chat.id);
    expect(chat.queuePausedByUser(chat.session)).toBe(false);
  });
});

describe("useUsageLimitNotice", () => {
  it("changes the automatic setting from the phone without replacing the reset time", () => {
    const chat = renderLimit();
    chat.mobileUsageActions.current!.automatic(chat.id, true);
    expect(chat.store.session(chat.id)?.usageLimit).toEqual({
      ...chat.session.usageLimit,
      resumeAtReset: true,
    });
    chat.onUsageLimitResumeAtReset(chat.id, false);
    expect(chat.store.ref.current[0].usageLimit?.resumeAtReset).toBe(false);
  });

  it("dismisses only the selected chat's notice", () => {
    const chat = renderLimit();
    const other = { ...chat.session, id: "other" };
    chat.store.setState([chat.session, other]);
    chat.onUsageLimitDismiss(chat.id);
    expect(chat.store.session(chat.id)?.usageLimit).toBeUndefined();
    expect(chat.store.session(other.id)).toBe(other);
  });
});

describe("useUsageLimit", () => {
  it("adopts the queue before clearing the limit and submitting the continuation", async () => {
    const chat = renderLimit();
    chat.queueRuntime.mockImplementation(() => {
      expect(chat.store.ref.current[0].usageLimit).toBe(chat.session.usageLimit);
      return undefined;
    });
    chat.submitSession.mockImplementation(() => {
      expect(chat.store.ref.current[0].usageLimit).toBeUndefined();
      return true;
    });
    expect(await chat.mobileUsageActions.current!.resume(chat.id)).toBe(true);
    expect(chat.queueRuntime).toHaveBeenCalledWith(chat.id);
    expect(chat.submitSession).toHaveBeenCalledWith(chat.id, CONTINUE_PROMPT, [],
      expect.objectContaining({ continuation: true, resumeFromLimit: true }));
  });

  it("keeps a manual retry after rejection and prevents another automatic handoff", async () => {
    setContinueElsewhereAuto(true);
    const usageLimit = { resetsAt: Date.now(), resumeAtReset: true };
    const chat = renderLimit({ usageLimit });
    chat.submitSession.mockReturnValue(false);
    expect(await chat.onUsageLimitResume(chat.id)).toBe(false);
    expect(chat.store.session(chat.id)?.usageLimit).toEqual({ ...usageLimit, resumeAtReset: false });
    expect(chat.autoHandoffTried.current.has(chat.id)).toBe(true);
    expect(loadAutoHandoffTried().has(chat.id)).toBe(true);
  });

  it("abandons a resume if the notice changed during handoff", async () => {
    const chat = renderLimit();
    chat.handoffStarting.current.set(chat.id, Promise.resolve());
    const pending = chat.onUsageLimitResume(chat.id);
    chat.onUsageLimitDismiss(chat.id);
    expect(await pending).toBe(false);
    expect(chat.submitSession).not.toHaveBeenCalled();
  });

  it("drops a recovered, unopened copy when another window took the reset", async () => {
    const usageLimit = { resetsAt: Date.now(), resumeAtReset: true };
    const chat = renderLimit({ usageLimit });
    chat.recoveredLimits.current.add(usageLimit);
    await Promise.resolve();
    const other = createArmedResumeStore();
    expect(await other.take(chat.id, usageLimit.resetsAt, () => true)).toBe(true);
    expect(await chat.onUsageLimitResume(chat.id)).toBe(false);
    expect(chat.store.session(chat.id)).toBeUndefined();
    expect(chat.submitSession).not.toHaveBeenCalled();
  });
});

describe("useStopLimitedTurn", () => {
  it("marks only the managed stop as part of the move and waits for idle", async () => {
    const chat = renderLimit({ busy: true });
    chat.onStop.mockImplementation(() => {
      expect(chat.stoppingToMove.current).toBe(true);
      expect(chat.movingChats.current.has(chat.id)).toBe(true);
    });
    const result = chat.stopLimitedTurn(chat.id);
    expect(chat.stoppingToMove.current).toBe(false);
    expect(chat.onStop).toHaveBeenCalledWith(chat.id, true);
    await vi.advanceTimersByTimeAsync(1);
    const idle = { ...chat.session, busy: false };
    chat.store.setState([idle]);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe(idle);
    expect(chat.moveHolds.current.has(chat.id)).toBe(true);
    expect(chat.movingChats.current.size).toBe(0);
  });

  it("returns null after the user cancels and preserves their pause", async () => {
    const chat = renderLimit({
      queueStatus: "paused",
      usageLimit: { resetsAt: Date.now(), queueWasPaused: true },
    });
    const result = chat.stopLimitedTurn(chat.id);
    chat.movingChats.current.delete(chat.id);
    expect(await result).toBeNull();
    expect(chat.moveHolds.current.size).toBe(0);
  });
});

describe("useUsageLimitEffects", () => {
  it("sends once after the grace period", async () => {
    const chat = renderLimit({ usageLimit: { resetsAt: Date.now(), resumeAtReset: true } });
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_LIMIT_RESUME_GRACE_MS - 1); });
    expect(chat.submitSession).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.submitSession).toHaveBeenCalledOnce();
    expect(chat.store.session(chat.id)?.usageLimit).toBeUndefined();
  });

  it("rechecks the latest session before a due timer sends", async () => {
    const chat = renderLimit({
      usageLimit: { resetsAt: Date.now() - USAGE_LIMIT_RESUME_GRACE_MS, resumeAtReset: true },
    });
    expect(chat.usageResumingRef.current.has(chat.id)).toBe(true);
    chat.store.setState([{ ...chat.session, busy: true }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(chat.usageResumingRef.current.size).toBe(0);
    expect(chat.submitSession).not.toHaveBeenCalled();
  });

  it("loads an overdue chat when another window arms it in storage", async () => {
    const chat = renderLimit();
    const resetsAt = Date.now() - 120_000;
    const usageLimit = { resetsAt, resumeAtReset: true };
    chat.ensureOpenSession.mockResolvedValue({ ...chat.session, id: "other", usageLimit });
    localStorage.setItem(ARMED_RESUMES_KEY, JSON.stringify({ other: resetsAt }));
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: ARMED_RESUMES_KEY }));
    });
    expect(chat.ensureOpenSession).toHaveBeenCalledExactlyOnceWith("other");
    expect(chat.recoveredLimits.current.has(usageLimit)).toBe(true);
    expect(chat.loadingResumes.current.size).toBe(0);
  });

  it("looks up a missing reset once and ignores the result after dismissal", async () => {
    const fetch = vi.spyOn(rateLimits, "fetchCodexRateLimits").mockResolvedValue({
      ...idleRateLimits("codex"),
      session: { usedPercent: 100, windowMinutes: 300, resetsAt: Date.now() + 60_000 },
    });
    const chat = renderLimit({ usageLimit: {}, providerAccountId: "work" });
    chat.store.setState([{ ...chat.session }]);
    chat.render();
    chat.onUsageLimitDismiss(chat.id);
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledExactlyOnceWith("work");
    expect(chat.store.session(chat.id)?.usageLimit).toBeUndefined();
  });

  it("reports an unavailable account without switching or resuming", async () => {
    const chat = renderLimit();
    await chat.usageLimitAccountChangeRef.current!(chat.id, "removed");
    expect(chat.enqueueHarnessEvent).toHaveBeenCalledWith(chat.id, expect.objectContaining({ type: "status" }));
    expect(chat.flushHarnessEvents).toHaveBeenCalledOnce();
    expect(chat.store.session(chat.id)).toBe(chat.session);
    expect(chat.submitSession).not.toHaveBeenCalled();
  });
});
