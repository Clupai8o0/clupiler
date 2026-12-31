// @vitest-environment happy-dom
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { startSmokeDriverIfEnabled } from "./driver";

type EventHandler = (event: { payload: unknown }) => void;

const tauri = vi.hoisted(() => ({
  label: "main",
  listeners: new Map<string, EventHandler>(),
  close: vi.fn(async () => undefined),
  unlisten: vi.fn(),
  allWindows: vi.fn(async () => [] as { label: string }[]),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: tauri.close }),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: tauri.label,
    listen: vi.fn(async (event: string, handler: EventHandler) => {
      tauri.listeners.set(event, handler);
      return tauri.unlisten;
    }),
  }),
  getAllWebviewWindows: tauri.allWindows,
}));

function config(steps: object[]) {
  return {
    script: { name: "driver", steps },
    outDir: "/tmp/smoke",
    launchedAtMs: 1,
  };
}

describe("startSmokeDriverIfEnabled", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    tauri.label = "main";
    tauri.listeners.clear();
    performance.clearMarks("monocode:ui-ready");
  });

  it("is a no-op when smoke_config returns null", async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    await startSmokeDriverIfEnabled();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("smoke_config");
  });

  it("warns once when smoke_config rejects", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("unknown command"));
    await startSmokeDriverIfEnabled();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("serves steps in a window that is not main without running the script", async () => {
    tauri.label = "window-2";
    performance.mark("monocode:ui-ready");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "smoke_config") return config([{ do: "wait", ms: 1000 }]);
      throw new Error(`unexpected invoke ${command}`);
    });

    await startSmokeDriverIfEnabled();

    expect(invoke).not.toHaveBeenCalledWith("smoke_write", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("smoke_exit", expect.anything());
    expect(emitTo).toHaveBeenCalledWith("main", "smoke:ready", {
      label: "window-2",
    });
    const onStep = tauri.listeners.get("smoke:step");
    expect(onStep).toBeDefined();
    onStep!({ payload: { id: 7, step: { do: "wait", ms: 0 } } });
    await vi.waitFor(() => {
      expect(emitTo).toHaveBeenCalledWith("main", "smoke:step-done", {
        id: 7,
        outcome: expect.objectContaining({ ok: true }),
      });
    });
  });

  it("runs the script in the main window", async () => {
    tauri.label = "main";
    performance.mark("monocode:ui-ready");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "smoke_config") {
        return config([{ do: "wait", ms: 0 }, { do: "quit" }]);
      }
      return undefined;
    });

    await startSmokeDriverIfEnabled();

    expect(invoke).toHaveBeenCalledWith(
      "smoke_write",
      expect.objectContaining({ name: "result.json" }),
    );
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 0 });
  });

  it("opens, relays to and closes the second window from main", async () => {
    tauri.label = "main";
    performance.mark("monocode:ui-ready");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "smoke_config") {
        return config([
          { do: "openWindow", timeout: 1000 },
          { do: "click", text: "Send", window: "second" },
          { do: "closeWindow" },
          { do: "quit" },
        ]);
      }
      if (command === "smoke_open_window") return "window-2";
      return undefined;
    });

    const running = startSmokeDriverIfEnabled();
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("smoke_open_window");
    });
    tauri.listeners.get("smoke:ready")!({
      payload: { label: "window-2" },
    });
    await vi.waitFor(() => {
      expect(emitTo).toHaveBeenCalledWith("window-2", "smoke:step", {
        id: 1,
        step: { do: "click", text: "Send" },
      });
    });
    tauri.listeners.get("smoke:step-done")!({
      payload: { id: 1, outcome: { ok: true, ms: 3 } },
    });
    await running;

    expect(emitTo).toHaveBeenCalledWith("window-2", "smoke:close");
    expect(invoke).toHaveBeenCalledWith("smoke_exit", { code: 0 });
  });
});
