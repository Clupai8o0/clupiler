// @vitest-environment happy-dom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { MOVE_IN_KEY } from "../../moveIn/model/moveIn";
import { phoneCommand } from "../../phoneHub/model/phoneHub";
import { planProjectOpenRun } from "../../projects/model/projectOpenRun";
import { setProjectDefaultProvider } from "../../sessions/model/projectProviders";
import { newSession } from "../../sessions/model/session";
import { setup } from "../../sessions/runtime/sessionRuntime.testkit";
import { initAppearance } from "../../settings/model/appearance";
import { newTab } from "../../workspace/model/layout";
import { startOnboarding } from "./startup";
import {
  decideOnboarding, endOnboarding, initializeOnboarding, ONBOARDING_KEY,
  onMessageAcceptance, onRuntimeMessage, setupSteps, showOnboarding, syncOnboardingStorage,
  useOnboarding, type SetupAgent,
} from "./onboarding";
import { parseSmokeScript } from "../../../platform/smoke/validate";
import smoke from "../../../../tests/smoke/onboarding.json";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const fresh = { hasProjects: false, hasSessions: false, imported: false, smoke: false };
const saved = () => JSON.parse(localStorage.getItem(ONBOARDING_KEY) ?? "null");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  vi.mocked(invoke).mockResolvedValue({ targetHasData: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  endOnboarding("skipped");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  ["fresh", null, {}, { state: "active" }],
  ["known project", null, { hasProjects: true }, { state: "done", reason: "existing" }],
  ["saved chat", null, { hasSessions: true }, { state: "done", reason: "existing" }],
  ["import", null, { imported: true }, { state: "done", reason: "existing" }],
  ["invalid JSON", "{", {}, { state: "done" }],
  ["invalid shape", '{"state":"yes"}', {}, { state: "done" }],
  ["corrupt active", '{"state":"active","reason":"skipped"}', {}, { state: "done" }],
  ["skipped", '{"state":"done","reason":"skipped"}', {}, { state: "done", reason: "skipped" }],
  ["smoke", null, { smoke: true }, { state: "done" }],
  ["seeded smoke", '{"state":"active"}', { smoke: true, hasProjects: true }, { state: "active" }],
] as const)("decides once for %s", (_, raw, profile, expected) => {
  expect(decideOnboarding(raw, { ...fresh, ...profile })).toEqual(expected);
});

it.each(["project", "session", "imported", "dismissed", "fresh", "smoke"])("initializes %s from the profile", async (kind) => {
  if (kind === "project") localStorage.setItem("monocode.projectRailPinned", '["/p"]');
  if (kind === "session") vi.mocked(invoke).mockResolvedValue({ targetHasData: true });
  if (kind === "imported" || kind === "dismissed") localStorage.setItem(MOVE_IN_KEY, JSON.stringify({ state: kind }));
  await startOnboarding(Promise.resolve(kind === "smoke" ? {} : null));
  expect(saved()).toEqual(kind === "smoke" ? null : ["fresh", "dismissed"].includes(kind)
    ? { state: "active" } : { state: "done", reason: "existing" });
  if (kind === "session") expect(invoke).toHaveBeenCalledWith("move_in_status");
});

it("stays quiet and undecided when saved chats can't be checked", async () => {
  vi.mocked(invoke).mockResolvedValue({ targetHasData: false, targetUnreadable: true });
  await startOnboarding(Promise.resolve(null));
  expect(saved()).toBeNull();
  vi.mocked(invoke).mockResolvedValue({ targetHasData: false });
  await startOnboarding(Promise.resolve(null));
  expect(saved()).toEqual({ state: "active" });
});

it("lets the app start while the saved chats check hangs, then shows setup", async () => {
  vi.useFakeTimers();
  try {
    let answer!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    let started = false;
    void startOnboarding(Promise.resolve(null)).then(() => { started = true; });
    await vi.advanceTimersByTimeAsync(499);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(true);
    expect(saved()).toBeNull();
    answer({ targetHasData: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(saved()).toEqual({ state: "active" });
  } finally {
    vi.useRealTimers();
  }
});

it("doesn't show setup after a message sent while the saved chats check hangs", async () => {
  let answer!: (value: unknown) => void;
  vi.mocked(invoke).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const started = startOnboarding(Promise.resolve(null));
  onMessageAcceptance(Promise.resolve(true));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
  answer({ targetHasData: false });
  await started;
  expect(saved()).toEqual({ state: "done", reason: "finished" });
});

it("starts no timer once setup is decided", async () => {
  localStorage.setItem(ONBOARDING_KEY, '{"state":"done"}');
  const timer = vi.spyOn(globalThis, "setTimeout");
  await startOnboarding(Promise.resolve(null));
  expect(timer).not.toHaveBeenCalled();
});

it("doesn't leave setup active when storage is too full to save Skip", () => {
  showOnboarding();
  const values = new Map([[ONBOARDING_KEY, '{"state":"active"}']]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => {
      if (value.length > '{"state":"active"}'.length) throw new Error("quota");
      values.set(key, value);
    },
  });
  endOnboarding("skipped");
  expect(values.get(ONBOARDING_KEY)).toBe('{"state":"done"}');
});

it("reads only the key when done, without reading the profile or watching storage", async () => {
  const read = vi.fn(() => '{"state":"done"}');
  vi.stubGlobal("localStorage", { getItem: read });
  const listen = vi.spyOn(window, "addEventListener");
  const profile = vi.fn();
  await initializeOnboarding(profile);
  expect(read).toHaveBeenCalledOnce();
  expect(profile).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
});

it.each(["getItem", "setItem"] as const)("stays done if storage throws on %s", async (method) => {
  const failure = vi.fn(() => { throw new Error("denied"); });
  vi.stubGlobal("localStorage", { getItem: () => null, [method]: failure });
  await initializeOnboarding(async () => fresh);
  expect(failure).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
  onMessageAcceptance(true);
  expect(saved()).toBeNull();
});

it("never overwrites a decision made during a slow profile read", async () => {
  await initializeOnboarding(async () => {
    localStorage.setItem(ONBOARDING_KEY, '{"state":"done","reason":"skipped"}');
    return fresh;
  });
  onMessageAcceptance(true);
  expect(saved()?.reason).toBe("skipped");
});

it.each([false, true])("finishes only on the first accepted send (deferred %s)", async (deferred) => {
  showOnboarding();
  onMessageAcceptance(false);
  onMessageAcceptance(Promise.reject(new Error("missing project")));
  onMessageAcceptance(Promise.resolve(false));
  await Promise.resolve();
  expect(saved()).toEqual({ state: "active" });
  onMessageAcceptance(deferred ? Promise.resolve(true) : true);
  if (deferred) expect(saved().state).toBe("active");
  await Promise.resolve();
  expect(saved()).toEqual({ state: "done", reason: "finished" });
  const write = vi.fn();
  vi.stubGlobal("localStorage", { setItem: write });
  onMessageAcceptance(true);
  expect(write).not.toHaveBeenCalled();
});

it.each([true, false])("finishes on a new phone send through the runtime (queued %s)", (queued) => {
  const h = setup();
  if (queued) h.send("existing");
  showOnboarding();
  const before = h.runtime.snapshot();
  const command = phoneCommand({ type: "send", sessionId: "chat", commandId: "test", text: "Hi" })!;
  expect(h.runtime.dispatch(command).accepted).toBe(true);
  const next = h.runtime.snapshot();
  onRuntimeMessage(next);
  onRuntimeMessage(next, next);
  if (queued) {
    const row = next.queue[0];
    onRuntimeMessage(next, { ...before, steeringIds: [row.id] });
    onRuntimeMessage(next, { ...before, pendingSteers: [row] });
  }
  expect(saved().state).toBe("active");
  onRuntimeMessage(next, before);
  expect(saved()?.reason).toBe("finished");
});

it("keeps an incompatible folder change from clearing files in the original tab", () => {
  const chat = newSession("claude", "/first");
  const tab = newTab(chat.id);
  setProjectDefaultProvider("/other", "fx", "");
  const input = { memory: new Map(), tabs: [tab], sessions: [chat], activeTabId: tab.id, paths: ["/other"] };
  expect(planProjectOpenRun(input)[0].action).toBe("reuse-blank");
  expect(planProjectOpenRun({ ...input, protectDraft: true })[0]).toMatchObject({
    action: "create", session: { cwd: "/other", harness: "fx" },
  });
});

it("hears settings changes during boot, dismisses a second window and handles replay", async () => {
  initAppearance(syncOnboardingStorage);
  localStorage.setItem(ONBOARDING_KEY, '{"state":"done"}');
  await initializeOnboarding(async () => fresh);
  localStorage.setItem(ONBOARDING_KEY, '{"state":"active"}');
  window.dispatchEvent(new StorageEvent("storage", { key: ONBOARDING_KEY, newValue: '{"state":"active"}' }));
  const container = document.createElement("div");
  const root = createRoot(container);
  function Window() { return useOnboarding() ? "active" : "done"; }
  act(() => root.render(createElement(Window)));
  expect(container.textContent).toBe("active");
  act(() => {
    localStorage.setItem(ONBOARDING_KEY, '{"state":"done","reason":"finished"}');
    window.dispatchEvent(new StorageEvent("storage", {
      key: ONBOARDING_KEY, newValue: '{"state":"done","reason":"finished"}',
    }));
  });
  expect(container.textContent).toBe("done");
  act(() => {
    localStorage.setItem(ONBOARDING_KEY, '{"state":"active"}');
    window.dispatchEvent(new StorageEvent("storage", {
      key: ONBOARDING_KEY, newValue: '{"state":"active"}',
    }));
    window.dispatchEvent(new StorageEvent("storage", {
      key: ONBOARDING_KEY, newValue: '{"state":"done"}',
    }));
  });
  expect(container.textContent).toBe("active");
  act(() => onMessageAcceptance(true));
  expect(saved()).toEqual({ state: "done", reason: "finished" });
  act(() => root.unmount());
});

it.each(["in", "out", "unknown"] as const)("requires a folder and a usable agent for starters (%s)", (signIn) => {
  const row: SetupAgent = { harness: "claude", accountId: "default", signIn };
  const agent = signIn === "out" ? undefined : row;
  expect(setupSteps([row], "claude", false)).toEqual({ agent, folder: false, starters: false });
  expect(setupSteps([row], "claude", true)).toEqual({ agent, folder: true, starters: !!agent });
  expect(setupSteps([], "claude", true).starters).toBe(false);
});

it("accepts the onboarding smoke script and the seed opts into setup", () => {
  const script = parseSmokeScript(smoke);
  const raw = script.seed?.localStorage?.[ONBOARDING_KEY] ?? null;
  expect(decideOnboarding(raw, { ...fresh, smoke: true }).state).toBe("active");
});
