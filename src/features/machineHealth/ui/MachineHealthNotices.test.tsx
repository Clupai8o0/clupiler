// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isAsleep, markAsleep, markAwake, resetAsleep } from "../../../integrations/harness/core/asleep";
import * as child from "../../../integrations/harness/core/child";
import { cancelHarnessTurn, getHarness, parkIdleHarnessSession, registerHarness, resetHarnessIdlePark, sendHarnessTurn } from "../../../integrations/harness/core/registry";
import * as ownership from "../../sessions/owner/chatOwnership";
import * as runtimes from "../../sessions/runtime/appRuntimes";
import { job, setup } from "../../sessions/runtime/sessionRuntime.testkit";
import { newSession } from "../../sessions/model/session";
import { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { takeRewindNotes } from "../../sessions/model/turnHistory";
import { saveBreakerSetting } from "../../settings/model/settings";
import * as power from "../../power/model/powerMode";
import { useSleepChatDeps } from "../hooks/useSleepChatDeps";
import { pendingBreakerTrip } from "../model/breakerLoop";
import { MachineHealthNotices } from "./MachineHealthNotices";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke, isTauri: () => false, convertFileSrc: (path: string) => path,
}));

const GB = 1024 ** 3;
const onOpenChat = vi.fn();
const onShowAsk = vi.fn();
const onOpenSettings = vi.fn();
const stopAgent = vi.fn(async () => {});
const stop = vi.fn();
let store: SessionStateStore;
let root: Root;
let smoke: boolean;
let keys: string[];
let buildPid: number;
let sampledPid: number;
let bytes: number;

function render(isWorking = () => false) {
  const sleep = { harnessOf: () => "claude" as const, isWorking, stop };
  return act(async () => root.render(
    <MachineHealthNotices store={store} sleep={sleep} onStop={stop}
      onOpenChat={onOpenChat} onOpenSettings={onOpenSettings} onShowAsk={onShowAsk} />,
  ));
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const notices = () => [...document.querySelectorAll<HTMLElement>("[data-breaker-chat]")];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  const ids = ["Build", "Tests", "Viewed", "Other"];
  store = new SessionStateStore(ids.map((id) => ({ ...newSession("claude", "/repo"), id, title: id })));
  smoke = false;
  keys = ["Build#1", "Tests", "Viewed"];
  buildPid = sampledPid = 10;
  bytes = 9.2 * GB;
  vi.spyOn(child, "liveAgentKeys").mockImplementation(() => keys);
  vi.spyOn(child, "pidForSession").mockImplementation((key) =>
    keys.includes(key) ? (key === "Build#1" ? buildPid : 20) : undefined);
  vi.spyOn(ownership, "runsChat").mockImplementation((id) => id !== "Viewed");
  registerHarness({
    id: "claude", live: true, stopSession: stopAgent,
    async sendTurn() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  invoke.mockImplementation(async (command) => {
    switch (command) {
      case "smoke_config": return smoke ? { steps: [] } : null;
      case "resource_total_memory": return 16 * GB;
      case "resource_usage": return { memoryPressure: 1, cpuPercent: 0 };
      case "resource_processes": return ["Build#1", "Tests", "Viewed", "Other"].map((sessionId) => ({
        sessionId, memoryBytes: bytes, agent: true, pid: sessionId === "Build#1" ? sampledPid : 20,
      }));
      default: throw new Error(command);
    }
  });
});

afterEach(() => {
  act(() => root.unmount());
  resetAsleep();
  resetHarnessIdlePark();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sleeps only our agents, writes both notes and keeps each notice until dismissed", async () => {
  await render();
  await advance(20_000);
  store.update((chats) => chats.map((chat) => chat.id === "Build" ? { ...chat, title: "Big build" } : chat));
  await render();
  await advance(10_000);
  expect(isAsleep("Build")).toBe(true);
  expect(isAsleep("Tests")).toBe(true);
  expect(stopAgent).toHaveBeenCalledTimes(2);
  expect(notices()).toHaveLength(2);
  const notice = notices().find((item) => item.dataset.breakerChat === "Build")!;
  expect(notice.textContent).toContain('Stopped "Big build": it was using 9.2 GB of memory, over the 8 GB limit. Your next message wakes it.');
  const text = "Clupiler stopped this chat: it was using 9.2 GB of memory, over the 8 GB limit. Send a message to wake it.";
  const chat = store.session("Build")!;
  expect(chat.blocks[chat.blocks.length - 1]).toMatchObject({ role: "system", notice: "interrupt", text });
  expect(takeRewindNotes(chat, "continue")).toContain(text);
  const click = (label: string) => act(() =>
    [...notice.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
  click("Open chat");
  click("Change limit");
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith("Build");
  expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("providers", "chat-memory-limit");
  await advance(120_000);
  expect(notices()).toHaveLength(2);
  act(() => notice.querySelector<HTMLButtonElement>('button[aria-label^="Dismiss"]')!.click());
  expect(notices().map((item) => item.dataset.breakerChat)).toEqual(["Tests"]);
  markAwake("Build");
  await advance(30_000);
  expect(stopAgent).toHaveBeenCalledTimes(3);
  expect(notices()).toHaveLength(2);
});

it("does not wait for a display-only run report after the local agent stopped", async () => {
  keys = ["Build#1"];
  const modelRuns = [{ id: "external", route: "codex", task: "review" as const, startedAt: Date.now(), expiresAt: Date.now() + 60_000 }];
  store.update((chats) => chats.map((chat) => ({ ...chat, modelRuns })));
  function Live() {
    const sleep = useSleepChatDeps(store.ref, { current: [] }, stop);
    return <MachineHealthNotices store={store} sleep={sleep} onStop={stop}
      onOpenChat={onOpenChat} onOpenSettings={onOpenSettings} onShowAsk={onShowAsk} />;
  }
  await act(async () => root.render(<Live />));
  await advance(41_000);
  expect(isAsleep("Build")).toBe(true);
  expect(store.session("Build")?.modelRuns).toEqual(modelRuns);
  expect(notices()).toHaveLength(1);
});

it("allows for the runtime fallback delay before the exit deadline", async () => {
  keys = ["Build#1"];
  let working = true;
  stop.mockImplementationOnce(() => new Promise<void>((resolve) => {
    working = false;
    setTimeout(resolve, 11_400);
  }));
  await render(() => working);
  await advance(41_000);
  expect(pendingBreakerTrip("Build")).toBeDefined();
  await advance(600);
  expect(notices()).toHaveLength(1);
});

it("stops the chat's background job and waits for its exit before sleeping", async () => {
  keys = ["Build#1"];
  const { runtime, port, watch } = setup();
  vi.spyOn(runtimes, "runtimeFor").mockReturnValue(runtime);
  watch.jobs([job("compile")]);
  await render(() => runtime.snapshot().jobs.length > 0);
  await advance(30_000);
  expect(port.stopJob).toHaveBeenCalledExactlyOnceWith("compile");
  expect(stopAgent).not.toHaveBeenCalled();
  watch.jobs([]);
  await advance(100);
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("Build");
  expect(notices()).toHaveLength(1);
});

it("still explains a stop when automatic parking confirms sleep first", async () => {
  keys = ["Build#1"];
  stop.mockImplementationOnce(() => markAsleep("Build"));
  await render(() => !isAsleep("Build"));
  await advance(30_100);
  expect(stopAgent).not.toHaveBeenCalled();
  expect(notices()).toHaveLength(1);
  expect(store.session("Build")?.pendingRewindNotes?.[0].kind).toBe("memory");
});

it("waits for a cancelled send to unwind after Stop returns", async () => {
  keys = ["Build#1"];
  let finish!: () => void;
  const provider = vi.spyOn(getHarness("claude")!, "sendTurn")
    .mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const turn = sendHarnessTurn({
    sessionId: "Build", harness: "claude", model: "claude:sonnet", cwd: "/repo",
    runtimeMode: "supervised", text: "first", onEvent: vi.fn(),
  });
  let working = true;
  stop.mockImplementationOnce(async () => {
    await cancelHarnessTurn("claude", "Build");
    working = false;
  });
  await render(() => working);
  await advance(30_500);
  expect(provider).toHaveBeenCalledOnce();
  finish();
  await turn;
  await advance(200);
  expect(notices()).toHaveLength(1);
});

it("waits for the idle timer's stop if it is still in progress", async () => {
  keys = ["Build#1"];
  await sendHarnessTurn({
    sessionId: "Build", harness: "claude", model: "claude:sonnet", cwd: "/repo",
    runtimeMode: "supervised", text: "first", onEvent: vi.fn(),
  });
  let finish!: () => void;
  let working = true;
  stopAgent.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  stop.mockImplementationOnce(() => {
    working = false;
    parkIdleHarnessSession("Build");
  });
  await render(() => working);
  await advance(30_100);
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("Build");
  expect(notices()).toHaveLength(0);
  await act(async () => { finish(); });
  expect(notices()).toHaveLength(1);
});

it("opens the existing Inbox Ask chat in a dialog and releases its host on close", async () => {
  keys = ["Build#1"];
  const inboxAsk = { key: "github:item", title: "Issue", url: "", provider: "github" as const };
  store.update((chats) => chats.map((chat) => ({ ...chat, inboxAsk })));
  await render();
  await advance(30_000);
  act(() => [...notices()[0].querySelectorAll("button")].find((button) => button.textContent === "Open chat")!.click());
  const portal = onShowAsk.mock.lastCall?.[0];
  expect(portal?.sessionId).toBe("Build");
  expect(portal.host.closest('[role="dialog"]')).toBeTruthy();
  expect(onOpenChat).not.toHaveBeenCalled();
  act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!.click());
  expect(onShowAsk).toHaveBeenLastCalledWith(null);
});

it("holds a resumed queue until the sleeping chat has its explanation", async () => {
  keys = ["Build#1"];
  const { runtime, turns, send } = setup();
  vi.spyOn(runtimes, "runtimeFor").mockReturnValue(runtime);
  let finish!: () => void;
  stopAgent.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  await render();
  await advance(30_000);
  send("phone");
  runtime.dispatch({ type: "queue.resume" });
  try {
    expect(turns).toHaveLength(0);
  } finally {
    await act(async () => { finish(); });
  }
  expect(store.session("Build")?.pendingRewindNotes?.[0].kind).toBe("memory");
  expect(turns).toHaveLength(1);
});

it("distinguishes a small overage from the rounded limit", async () => {
  keys = ["Build#1"];
  bytes = 8.04 * GB;
  await render();
  await advance(30_000);
  expect(notices()[0].textContent).toContain("8.04 GB of memory, over the 8 GB limit");
});

it("describes a tiny overage without repeating the limit", async () => {
  keys = ["Build#1"];
  bytes = 8 * GB + 4096;
  await render();
  await advance(30_000);
  expect(notices()[0].textContent).toContain("it was using just over the 8 GB memory limit.");
});

it("ignores a tool sample when its agent exited during the read", async () => {
  keys = ["Build#1"];
  const base = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command) => command === "resource_processes"
    ? [{ sessionId: "Build#1", agent: false, pid: 42, memoryBytes: bytes }]
    : base(command));
  await render();
  await advance(30_000);
  expect(stopAgent).not.toHaveBeenCalled();
});

it("does not stop a replacement agent on a sample of the previous process", async () => {
  keys = ["Build#1"];
  await render();
  await advance(20_000);
  buildPid = 11;
  await advance(10_000);
  expect(stopAgent).not.toHaveBeenCalled();
  sampledPid = 11;
  await advance(30_000);
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("Build");
});

it.each([false, true])("accepts a smaller cap only with a native smoke config (smoke: %s)", async (enabled) => {
  smoke = enabled;
  localStorage.setItem("monocode.smoke.breakerCapBytes", String(150 * 1024 ** 2));
  keys = ["Build#1"];
  bytes = 300 * 1024 ** 2;
  vi.spyOn(power, "powerSaving").mockReturnValue(true);
  await render();
  await advance(89_999);
  expect(stopAgent).not.toHaveBeenCalled();
  await advance(1);
  expect(notices()).toHaveLength(enabled ? 1 : 0);
  if (enabled) {
    expect(notices()[0].textContent).toContain("300 MB of memory, over the 150 MB limit");
  }
});

it("skips process reads when no local agent runs and follows the saved setting", async () => {
  keys = [];
  await render();
  await advance(30_000);
  keys = ["Tests"];
  saveBreakerSetting("off");
  await advance(30_000);
  expect(invoke).not.toHaveBeenCalledWith("resource_processes");
  saveBreakerSetting("quarter");
  bytes = 5 * GB;
  await advance(30_000);
  expect(notices()).toHaveLength(1);
});
