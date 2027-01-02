// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { isAsleep, markAsleep, resetAsleep } from "../../../integrations/harness/core/asleep";
import { registerHarness, resetHarnessIdlePark } from "../../../integrations/harness/core/registry";
import { newSession } from "../../sessions/model/session";
import * as runtimes from "../../sessions/runtime/appRuntimes";
import { job, setup } from "../../sessions/runtime/sessionRuntime.testkit";
import { ResourcePressureNotice } from "./ResourcePressureNotice";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke, isTauri: () => false, convertFileSrc: (path: string) => path,
}));

afterEach(() => {
  vi.restoreAllMocks();
  resetAsleep();
  resetHarnessIdlePark();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  invoke.mockReset();
});

it.each(["working", "idle", "job", "parked"])("keeps Stop and offers Sleep for eligible chats (%s)", async (state) => {
  let working = state !== "idle";
  const { runtime, watch, port } = setup();
  vi.spyOn(runtimes, "runtimeFor").mockReturnValue(runtime);
  if (state === "job") {
    watch.jobs([job("compile")]);
  }
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stopAgent = vi.fn(async () => {});
  registerHarness({
    id: "claude", live: true, stopSession: stopAgent,
    async sendTurn() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  const sessions = { current: ["Build", "Remote"].map((id) => ({
    ...newSession("claude", "/repo"), id, title: id,
  })) };
  const rows = sessions.current.map(({ id }, pid) => ({
    sessionId: working ? `${id}#1` : id, agent: true, memoryBytes: 2 ** 31, command: "agent", cpuPercent: 0, pid, identity: id,
  }));
  invoke.mockImplementation(async (command) => {
    if (command === "resource_usage") {
      return { cpuPercent: 0, memoryPressure: 4 };
    }
    return command === "resource_processes" ? rows : [];
  });
  const chipHost = document.createElement("span");
  const root = createRoot(document.createElement("div"));
  const stop = vi.fn(() => {
    if (state === "parked") {
      markAsleep("Build");
    }
    working = false;
  });
  const busy = working;
  const sleep = {
    harnessOf: () => "claude" as const, isEngineChat: (id: string) => id === "Remote",
    isWorking: () => working || !!runtime.snapshot().jobs.length, stop,
  };
  const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector);
  try {
    await act(async () => root.render(createElement(ResourcePressureNotice, {
      sessions, sleep, chipHost, onStopAgent: vi.fn(), onStopSession: vi.fn(),
    })));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await act(async () => chipHost.querySelector("button")!.click());
    const label = busy ? "Stop and sleep" : "Sleep";
    expect(button('[aria-label="Stop session Build"]')).toBeTruthy();
    expect(button('[aria-label="Stop suggested session Build"]')).toBeTruthy();
    const suggested = button('[data-stop-suggestion] [data-sleep-chat="Build"]');
    const running = button('[data-resource-session="Build"] [data-sleep-chat]');
    expect(suggested?.textContent).toBe(label);
    expect(running?.textContent).toBe(label);
    expect(button('[data-sleep-chat="Remote"]')).toBeNull();
    await act(async () => (busy ? suggested : running)!.click());
    if (state === "job") {
      expect(port.stopJob).toHaveBeenCalledExactlyOnceWith("compile");
      watch.jobs([]);
      await act(async () => vi.advanceTimersByTimeAsync(100));
    }
    expect(stop).toHaveBeenCalledTimes(busy ? 1 : 0);
    if (state === "parked") {
      expect(stopAgent).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain("Couldn't stop this work.");
    } else {
      expect(stopAgent).toHaveBeenCalledExactlyOnceWith("Build");
    }
    expect(isAsleep("Build")).toBe(true);
    expect(button('[data-sleep-chat="Build"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
