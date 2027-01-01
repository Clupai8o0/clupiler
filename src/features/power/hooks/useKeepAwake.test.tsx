// @vitest-environment happy-dom
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setKeepAwakeMode } from "../model/keepAwake";
import { powerSaving, setSystemLowPower } from "../model/powerMode";
import * as powerSystem from "../model/powerSystem";
import { useKeepAwake } from "./useKeepAwake";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("../../../platform/tauri/platform", () => ({ IS_MAC: true }));
const listeners = new Set<() => void>();
let working: string[];
vi.mock("../../sessions/runtime/appRuntimes", () => ({
  unattendedRuntimeIds: () => working,
  subscribeRuntimeWork: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));

function work(...ids: string[]) {
  working = ids;
  for (const listener of listeners) {
    listener();
  }
}

function Window() {
  useKeepAwake();
  return null;
}

let root: Root;
function mount() {
  act(() => root.render(<Window />));
}

const pageOptions = {
  headers: { "x-clupiler-page": "42", "x-clupiler-request": expect.any(String) },
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(invoke).mockResolvedValueOnce({ on: false, page: 42 });
  await powerSystem.readSystemPower();
  vi.mocked(invoke).mockClear();
  localStorage.clear();
  working = [];
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  setSystemLowPower(false, "reset");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useKeepAwake", () => {
  it("rechecks power after the listener connects even if a turn read it first", async () => {
    let connected!: () => void;
    vi.mocked(listen).mockReturnValueOnce(new Promise((resolve) => {
      connected = () => resolve(() => {});
    }));
    const watch = powerSystem.startPowerSystemWatch();
    vi.mocked(invoke).mockResolvedValueOnce({ on: false, page: 42 });
    await powerSystem.readSystemPower();
    vi.mocked(invoke).mockResolvedValueOnce({ on: true, page: 42 });
    connected();
    const stop = await watch;
    stop();
    expect(powerSaving()).toBe(true);
  });

  it("checks a recovered Low Power Mode reading before taking a hold", async () => {
    vi.spyOn(powerSystem, "powerPage", "get").mockReturnValueOnce(undefined);
    vi.mocked(invoke).mockResolvedValueOnce({ on: true, page: 42 });
    mount();
    work("a");
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("power_low_power_mode");
    setSystemLowPower(false, "test");
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: true }, pageOptions);
  });

  it("skips a request superseded while waiting for the page token", async () => {
    vi.spyOn(powerSystem, "powerPage", "get").mockReturnValueOnce(undefined);
    vi.mocked(invoke).mockResolvedValueOnce({ on: false, page: 42 });
    mount();
    work("a");
    setKeepAwakeMode("never");
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("power_low_power_mode");
  });

  it("holds once across chats and releases five seconds after the last one finishes", async () => {
    mount();
    expect(invoke).not.toHaveBeenCalled();
    work("a");
    work("a", "b");
    work("b");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("keep_awake_set", { on: true }, pageOptions);
    work();
    await vi.advanceTimersByTimeAsync(4999);
    work();
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: false }, pageOptions);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("counts work on mount and keeps the hold between queued turns", () => {
    work("a");
    mount();
    work();
    vi.advanceTimersByTime(4000);
    work("a");
    vi.advanceTimersByTime(5000);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("keep_awake_set", { on: true }, pageOptions);
  });

  it("sends a newer release on unmount without waiting for a reply", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(invoke).mockReturnValueOnce(pending);
    mount();
    work("a");
    act(() => root.render(null));
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: false }, pageOptions);
    const [start, stop] = vi.mocked(invoke).mock.calls.map(([, , options]) =>
      Number(new Headers(options?.headers).get("x-clupiler-request")),
    );
    expect(stop).toBeGreaterThan(start);
    finish();
    await pending;
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("retries a failed change and stops retrying as soon as it succeeds", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mount();
    vi.mocked(invoke).mockRejectedValueOnce(new Error("unavailable"));
    work("a");
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: true }, pageOptions);
    vi.mocked(invoke).mockRejectedValueOnce(new Error("unavailable"));
    work();
    await vi.advanceTimersByTimeAsync(10000);
    expect(invoke).toHaveBeenNthCalledWith(4, "keep_awake_set", { on: false }, pageOptions);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("drops a pending retry when the setting changes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mount();
    vi.mocked(invoke).mockRejectedValueOnce(new Error("unavailable"));
    work("a");
    await vi.advanceTimersByTimeAsync(500);
    setKeepAwakeMode("never");
    await vi.advanceTimersByTimeAsync(5000);
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: false }, pageOptions);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("releases immediately in power saving unless set to Always", async () => {
    mount();
    work("a");
    await Promise.resolve();
    setSystemLowPower(true, "test");
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: false }, pageOptions);
    await Promise.resolve();
    setKeepAwakeMode("always");
    expect(invoke).toHaveBeenNthCalledWith(3, "keep_awake_set", { on: true }, pageOptions);
    setSystemLowPower(false, "test");
    setSystemLowPower(true, "test");
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("does nothing under Never, even when a turn ends", () => {
    setKeepAwakeMode("never");
    mount();
    work("a");
    work();
    vi.advanceTimersByTime(6000);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("respects another window switching to Never during the grace period", async () => {
    mount();
    work("a");
    await Promise.resolve();
    work();
    localStorage.setItem("monocode.keepAwake.v1", "never");
    window.dispatchEvent(new StorageEvent("storage", { key: "monocode.keepAwake.v1" }));
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: false }, pageOptions);
    vi.advanceTimersByTime(5000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("releases on unmount and stops following work, power and settings", async () => {
    mount();
    work("a");
    await Promise.resolve();
    act(() => root.render(null));
    expect(invoke).toHaveBeenNthCalledWith(2, "keep_awake_set", { on: false }, pageOptions);
    work("b");
    setSystemLowPower(true, "test");
    setKeepAwakeMode("always");
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
  });
});
