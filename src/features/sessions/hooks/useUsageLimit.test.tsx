// @vitest-environment happy-dom
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasScheduledResume } from "../../../app/hooks/useIdleSessionDetach";
import { appendUser, applyHarnessEvents, stopStreaming } from "../../../integrations/harness/core/apply";
import type { HarnessEvent } from "../../../integrations/harness/core/types";
import * as harnessUsage from "../../providers/model/harnessUsage";
import { idleRateLimits } from "../../providers/model/rateLimits";
import * as rateLimits from "../../providers/model/rateLimitsFetch";
import { createArmedResumeStore } from "../data/armedResumes";
import { loadAutoHandoffTried, setContinueElsewhereAuto } from "../model/continueElsewhere";
import { CONTINUE_PROMPT } from "../model/inFlight";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { mobileUsageLimit, setResumeAtResetDefault, USAGE_LIMIT_RESUME_GRACE_MS } from "../model/usageLimit";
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
  const deliver = (...events: HarnessEvent[]) => {
    store.setState([applyHarnessEvents(store.session(id)!, events)]);
    render();
    return store.session(id)!.usageLimit;
  };
  render();
  return {
    ...actions,
    deliver,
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

describe("new usage limits", () => {
  it("arms a new local limit and sends once after its reset and grace", async () => {
    const chat = renderLimit({ usageLimit: undefined });
    const resetsAt = Date.now() + 5_000;
    expect(chat.deliver({ type: "usage.limited", resetsAt })).toEqual({
      resetsAt, resumeAtReset: true, armedByDefault: true,
    });
    setResumeAtResetDefault(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000 + USAGE_LIMIT_RESUME_GRACE_MS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.submitSession).toHaveBeenCalledExactlyOnceWith(
      chat.id, CONTINUE_PROMPT, [], expect.objectContaining({ resumeFromLimit: true }),
    );
  });

  it("leaves the current limit alone when the default changes, then arms the next one", () => {
    setResumeAtResetDefault(false);
    const chat = renderLimit({ usageLimit: undefined });
    const resetsAt = Date.now() + 60_000;
    expect(chat.deliver({ type: "usage.limited", resetsAt })).toEqual({ resetsAt });
    setResumeAtResetDefault(true);
    expect(chat.deliver({ type: "usage.limited", resetsAt: resetsAt + 1 })).toEqual({ resetsAt: resetsAt + 1 });
    chat.onUsageLimitDismiss(chat.id);
    expect(chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 60s." }))
      .toEqual({ resetsAt, resumeAtReset: true, armedByDefault: true });
  });

  it("leaves remote limits unscheduled", () => {
    const chat = renderLimit({ usageLimit: undefined, cwd: "remote://host/project" });
    const resetsAt = Date.now() + 60_000;
    expect(chat.deliver({ type: "usage.limited", resetsAt })).toEqual({ resetsAt });
    expect(localStorage.getItem(ARMED_RESUMES_KEY)).toBeNull();
  });

  it("keeps the button's cancellation when a provider supplies or changes the time", () => {
    const chat = renderLimit({ usageLimit: undefined, harness: "cursor", queueStatus: "paused" });
    expect(chat.deliver({ type: "session.error", message: "Usage limit reached" })).toEqual({
      queueWasPaused: true, resumeAtReset: true, armedByDefault: true,
    });
    chat.onUsageLimitResumeAtReset(chat.id, false);
    const resetsAt = Date.now() + 60_000;
    const cancelled = { queueWasPaused: true, resumeAtReset: false };
    expect(chat.store.session(chat.id)?.usageLimit).toStrictEqual(cancelled);
    expect(chat.deliver({ type: "usage.limited", resetsAt }, { type: "usage.limited" }))
      .toEqual({ ...cancelled, resetsAt });
    expect(chat.deliver({ type: "usage.limited", resetsAt: resetsAt + 1 }))
      .toEqual({ ...cancelled, resetsAt: resetsAt + 1 });
    expect(localStorage.getItem(ARMED_RESUMES_KEY)).toBeNull();
  });

  it("keeps the default through a reset lookup until a person chooses on the phone", async () => {
    const resetsAt = Date.now() + 60_000;
    vi.spyOn(rateLimits, "fetchCodexRateLimits").mockResolvedValue({
      ...idleRateLimits("codex"),
      session: { usedPercent: 100, windowMinutes: 300, resetsAt },
    });
    const chat = renderLimit({ usageLimit: undefined });
    chat.deliver({ type: "usage.limited" });
    expect(hasScheduledResume(chat.store.session(chat.id)!)).toBe(true);
    await Promise.resolve();
    const limited = chat.store.session(chat.id)!;
    expect(limited.usageLimit).toEqual({ resetsAt, resumeAtReset: true, armedByDefault: true });
    expect(JSON.stringify(mobileUsageLimit(limited))).not.toContain("armedByDefault");
    chat.mobileUsageActions.current!.automatic(chat.id, true);
    expect(chat.store.session(chat.id)?.usageLimit).toStrictEqual({ resetsAt, resumeAtReset: true });
    expect(mobileUsageLimit(chat.store.session(chat.id)!)!.token).not.toBe(mobileUsageLimit(limited)!.token);
  });

  it("applies the original lookup to the current choice if cancelled while waiting", async () => {
    const resetsAt = Date.now() + 60_000;
    const fetch = vi.spyOn(rateLimits, "fetchCodexRateLimits").mockResolvedValueOnce({
      ...idleRateLimits("codex"),
      session: { usedPercent: 100, windowMinutes: 300, resetsAt },
    }).mockResolvedValue(idleRateLimits("codex"));
    const chat = renderLimit({ usageLimit: undefined });
    chat.deliver({ type: "usage.limited" });
    chat.onUsageLimitResumeAtReset(chat.id, false);
    chat.render();
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledOnce();
    expect(chat.store.session(chat.id)?.usageLimit).toStrictEqual({ resetsAt, resumeAtReset: false });
    expect(localStorage.getItem(ARMED_RESUMES_KEY)).toBeNull();
  });

  it.each([30_000, 3600_000])("waits for the longer of a plain error and a pending lookup (%i ms)", async (delay) => {
    vi.spyOn(rateLimits, "fetchCodexRateLimits").mockResolvedValue({
      ...idleRateLimits("codex"),
      session: { usedPercent: 100, windowMinutes: 300, resetsAt: Date.now() + delay },
    });
    const chat = renderLimit({ usageLimit: undefined });
    chat.deliver({ type: "usage.limited" });
    chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 60s." });
    await Promise.resolve();
    expect(chat.store.session(chat.id)?.usageLimit).toEqual({
      resetsAt: Date.now() + Math.max(delay, 60_000), resumeAtReset: true, armedByDefault: true,
    });
  });

  it("does not spend the retry on an estimate while the provider is still answering", async () => {
    const limits = idleRateLimits("codex");
    let answer!: (value: typeof limits) => void;
    vi.spyOn(rateLimits, "fetchCodexRateLimits").mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const chat = renderLimit({ usageLimit: undefined });
    chat.deliver({ type: "usage.limited" });
    chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 5s." });
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.submitSession).not.toHaveBeenCalled();
    const resetsAt = Date.now() + 3600_000;
    answer({ ...limits, session: { usedPercent: 100, windowMinutes: 300, resetsAt } });
    await Promise.resolve();
    chat.render();
    expect(chat.store.session(chat.id)?.usageLimit?.resetsAt).toBe(resetsAt);
    await act(async () => { await vi.advanceTimersByTimeAsync(3600_000 + USAGE_LIMIT_RESUME_GRACE_MS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat.submitSession).toHaveBeenCalledOnce();
  });

  it("keeps a closed chat only while looking up an unknown reset and accepts a later valid error", async () => {
    const resetsAt = Date.now() + 40 * 86_400_000;
    vi.spyOn(rateLimits, "fetchCodexRateLimits").mockResolvedValue({
      ...idleRateLimits("codex"),
      session: { usedPercent: 100, windowMinutes: 300, resetsAt },
    });
    const chat = renderLimit({ usageLimit: undefined });
    const automatic = { resumeAtReset: true, armedByDefault: true };
    expect(chat.deliver({ type: "usage.limited", resetsAt })).toEqual(automatic);
    expect(hasScheduledResume(chat.store.session(chat.id)!)).toBe(true);
    const before = chat.store.snapshot();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(chat.store.snapshot()).not.toBe(before);
    expect(hasScheduledResume(chat.store.session(chat.id)!)).toBe(false);
    expect(localStorage.getItem(ARMED_RESUMES_KEY)).toBeNull();
    expect(chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 60s." }))
      .toStrictEqual({ ...automatic, resetsAt: Date.now() + 60_000 });
    expect(hasScheduledResume(chat.store.session(chat.id)!)).toBe(true);
  });

  it("does not re-arm or move a default-armed chat after a failed attempt", async () => {
    setContinueElsewhereAuto(true);
    const chat = renderLimit({ usageLimit: undefined });
    chat.submitSession.mockReturnValue(false);
    const resetsAt = Date.now() - USAGE_LIMIT_RESUME_GRACE_MS;
    chat.deliver({ type: "usage.limited", resetsAt });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(chat.deliver({ type: "usage.limited", resetsAt: resetsAt + 1 }))
      .toStrictEqual({ resetsAt: resetsAt + 1, resumeAtReset: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(chat.submitSession).toHaveBeenCalledOnce();
    expect(loadAutoHandoffTried().has(chat.id)).toBe(true);
  });

  it("keeps a chat's choice when a later error reports a longer wait", () => {
    const chat = renderLimit({ usageLimit: undefined });
    chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 60s." });
    chat.onUsageLimitResumeAtReset(chat.id, false);
    expect(chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 10m." }))
      .toStrictEqual({ resetsAt: Date.now() + 600_000, resumeAtReset: false });
  });

  it("does not loop when the provider refuses the continue, even with a new reset time", async () => {
    const chat = renderLimit({ usageLimit: undefined });
    const resetsAt = Date.now() - USAGE_LIMIT_RESUME_GRACE_MS;
    chat.deliver({ type: "usage.limited", resetsAt });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(chat.submitSession).toHaveBeenCalledOnce();
    const [, text, , options] = chat.submitSession.mock.calls[0];
    const retry = appendUser(chat.store.session(chat.id)!, text, [], { resumeFromLimit: options?.resumeFromLimit });
    chat.store.setState([retry]);
    chat.render();
    expect(chat.deliver({ type: "usage.limited", resetsAt })).toEqual({ resetsAt, resumeAtReset: false });
    expect(chat.deliver({ type: "session.error", message: "Usage limit reached. Resets in 60s." }))
      .toStrictEqual({ resetsAt: Date.now() + 60_000, resumeAtReset: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(chat.submitSession).toHaveBeenCalledOnce();
    chat.onUsageLimitDismiss(chat.id);
    chat.store.setState([stopStreaming(appendUser(chat.store.session(chat.id)!, CONTINUE_PROMPT))]);
    expect(chat.deliver({ type: "usage.limited", resetsAt: Date.now() + 60_000 }))
      .toMatchObject({ resumeAtReset: true, armedByDefault: true });
  });
});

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
