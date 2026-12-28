// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";
import { applyHarnessEvent } from "../../../integrations/harness/core/apply";
import type { RuntimeView } from "../model/needsYou";
import { resetClearedNeedsForTest } from "../model/clearedNeeds";
import { claimSharedAlert } from "../../notifications/model/sharedAlerts";
import { syncDockBadge } from "../../notifications/model/dockBadge";
import { useNeedsYou, type EngineNeeds, type NeedsYouState } from "./useNeedsYou";

const announce = vi.hoisted(() => vi.fn());
const alerts = vi.hoisted(() => ({ here: true as boolean | undefined }));
vi.mock("../../notifications/hooks/useAlertWindow", () => ({ useAlertWindow: () => alerts.here }));
const views = new Map<string, RuntimeView>();
vi.mock("../../notifications/model/notifications", () => ({
  announceSessionNeeds: announce,
  isWindowFocused: () => false,
  subscribeWindowFocused: () => () => {},
}));
vi.mock("../../notifications/model/dockBadge", () => ({ syncDockBadge: vi.fn() }));
const tick = vi.hoisted(() => ({ run: () => {} }));
vi.mock("../../power/model/powerTimers", () => ({
  powerTimer: (run: () => void) => {
    tick.run = run;
    return () => {};
  },
}));
vi.mock("./runtimeViews", () => ({
  runtimeViews: () => views,
  subscribeRuntimeViews: () => () => {},
}));
vi.mock("../../sessions/runtime/appRuntimes", () => ({
  runtimeFor: (id: string) => views.has(id) ? { snapshot: () => views.get(id) } : undefined,
}));

let root: Root;
let count: number;
let clear: () => void;
function Probe({ session }: { session: Session }) {
  const needs = useNeedsYou([session], undefined);
  count = needs.count;
  clear = needs.clear;
  return null;
}
async function render(session: Session) {
  await act(async () => root.render(createElement(Probe, { session })));
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  views.clear();
  alerts.here = true;
  announce.mockClear();
  resetClearedNeedsForTest();
  localStorage.clear();
  tick.run = () => {};
});

it("announces a live OpenCode quota error once without a session runtime", async () => {
  const session = newSession("opencode", "/repo");
  await render(session);
  const limited = applyHarnessEvent(session, { type: "session.error", message: "Quota exhausted" });
  await render(limited);
  await render({ ...limited });
  expect(count).toBe(1);
  expect(announce).toHaveBeenCalledTimes(1);
  expect(announce).toHaveBeenCalledWith(limited, expect.objectContaining({ kind: "limit" }), false);
});

it("does not relight a dismissed limit after a separately fetched reset, but alerts for a new turn", async () => {
  const session = newSession("codex", "/repo");
  const at = Date.now() - 1000;
  const failure = (at: number): RuntimeView => ({
    phase: "failed", failure: { kind: "limit" }, queuePaused: false, heldCount: 0,
    lastEnding: { status: "failed", at, kind: "limit" },
  });
  views.set(session.id, failure(at));
  await render({ ...session, usageLimit: {} });
  expect(count).toBe(1);
  await render({ ...session, usageLimit: { resetsAt: at + 500 } });
  expect(count).toBe(0);
  await render(session);
  expect(count).toBe(0);
  expect(announce).toHaveBeenCalledTimes(1);
  views.set(session.id, failure(Date.now()));
  await render(session);
  expect(count).toBe(1);
  expect(announce).toHaveBeenCalledTimes(2);
});

it("Clear takes a paused queue off the count until it is paused again, and keeps a question", async () => {
  const session: Session = {
    ...newSession("cursor", "/repo"),
    queuedMessages: [{ id: "q", text: "Then run the tests", attachments: [] }],
    queueStatus: "paused",
  };
  await render(session);
  expect(count).toBe(1);
  await act(async () => clear());
  expect(count).toBe(0);
  // Still paused: stays cleared.
  await render({ ...session });
  expect(count).toBe(0);
  // Resumed, then paused again: a new case.
  await render({ ...session, queueStatus: "active" });
  await render({ ...session, queueStatus: "paused" });
  expect(count).toBe(1);

  const asking: Session = {
    ...newSession("cursor", "/repo"),
    pendingQuestion: { requestId: 7, title: "Which one?", questions: [] },
  };
  await render(asking);
  expect(count).toBe(1);
  await act(async () => clear());
  expect(count).toBe(1);
});

const asks = (id: string, requestId: number): Session => ({
  ...newSession("codex", "/repo"), id, pendingQuestion: { requestId, title: "Which color?", questions: [] },
});
let state: NeedsYouState;
function EngineProbe({ sessions, active, engine }: { sessions: Session[]; active?: string; engine: EngineNeeds }) {
  state = useNeedsYou(sessions, active, undefined, engine);
  return null;
}
const showEngine = (sessions: Session[], engine: Omit<EngineNeeds, "runs">, active?: string, run = "r") =>
  act(async () => root.render(createElement(EngineProbe, {
    sessions, active, engine: { ...engine, runs: new Map([["phone", run]]) },
  })));

it("alerts once per request of a phone chat and counts it on the bell, the Dock and its project", async () => {
  const phone = asks("phone", 1);
  await showEngine([newSession("codex", "/repo")], { waiting: [phone], tabs: new Map() });
  expect(state.items).toMatchObject([{ sessionId: "phone", kind: "question", projectPath: "/repo" }]);
  expect([state.count, [...state.byProject]]).toEqual([1, [["/repo", 1]]]);
  expect(syncDockBadge).toHaveBeenLastCalledWith(1);
  expect(announce.mock.calls).toEqual([[phone, { kind: "question", requestId: 1 }, false]]);
  await showEngine([], { waiting: [{ ...phone }], tabs: new Map() });
  expect(announce).toHaveBeenCalledTimes(1);
  await showEngine([], { waiting: [asks("phone", 2)], tabs: new Map() });
  expect(announce).toHaveBeenCalledTimes(2);
  await showEngine([], { waiting: [], tabs: new Map() });
  expect(state.count).toBe(0);
  expect(syncDockBadge).toHaveBeenLastCalledWith(0);
});

it("counts a phone chat open in a tab once, marks the tab, and knows it is on screen", async () => {
  // The tab's own copy still holds the question after it was answered elsewhere.
  const tab = asks("tab", 1);
  const tabs = new Map([["tab", "phone"]]);
  await showEngine([tab], { waiting: [asks("phone", 1)], tabs }, "tab");
  expect(state.count).toBe(1);
  expect(state.bySession.get("tab")).toBe("question");
  expect(announce.mock.calls).toEqual([[expect.objectContaining({ id: "phone" }), expect.anything(), true]]);
  await showEngine([tab], { waiting: [], tabs }, "tab");
  expect(state.count).toBe(0);
  expect(state.bySession.size).toBe(0);
});

it("leaves the banner and the Dock count of a phone chat to the window that alerts", async () => {
  const engine = { waiting: [asks("phone", 1)], tabs: new Map<string, string>() };
  alerts.here = undefined;
  await showEngine([], engine);
  expect(announce).not.toHaveBeenCalled();
  alerts.here = false;
  await showEngine([], { ...engine });
  expect(state.count).toBe(1);
  expect(syncDockBadge).toHaveBeenLastCalledWith(0);
  // The window that alerted closes: this one takes over its Dock count.
  claimSharedAlert("phone|1|r");
  alerts.here = true;
  await showEngine([], { ...engine });
  expect(announce).not.toHaveBeenCalled();
  expect(syncDockBadge).toHaveBeenLastCalledWith(1);
  // The same request number in a later turn is another request.
  await showEngine([], engine, undefined, "r2");
  expect(announce).toHaveBeenCalledTimes(1);
});

it("does not repeat a question left without a request when its chat changes", async () => {
  const engine = { waiting: [asks("phone", -1)], tabs: new Map<string, string>() };
  await showEngine([], engine, undefined, "100");
  await showEngine([], engine, undefined, "200");
  expect(announce).toHaveBeenCalledTimes(1);
});

it("sends a request no window alerted for once it takes over, and reminds once", async () => {
  vi.useFakeTimers();
  try {
    const engine = { waiting: [asks("phone", 1)], tabs: new Map<string, string>() };
    alerts.here = false;
    await showEngine([], engine);
    vi.advanceTimersByTime(3_600_000);
    tick.run();
    expect(announce).not.toHaveBeenCalled();
    alerts.here = true;
    await showEngine([], { ...engine });
    expect(announce).toHaveBeenCalledTimes(1);
    tick.run();
    tick.run();
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenLastCalledWith(engine.waiting[0], { kind: "question", requestId: 1 }, false, true);
  } finally {
    vi.useRealTimers();
  }
});
