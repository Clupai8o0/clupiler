// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { newTab } from "../../workspace/model/layout";
import { getHarness, resetHarnessIdlePark, sendHarnessTurn, sleepHarnessSession } from "../../../integrations/harness/core/registry";
import { resetAsleep } from "../../../integrations/harness/core/asleep";

type PaneProps = ComponentProps<typeof import("../../workspace/ui/PaneTree").PaneTree>;
const { pane } = vi.hoisted(() => ({ pane: vi.fn((_props: PaneProps) => null) }));
vi.mock("../../workspace/ui/PaneTree", () => ({ PaneTree: pane }));
vi.mock("../../../app/shell/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("../../terminal/ui/ProjectTerminalDock", () => ({ ProjectTerminalDock: () => null }));

it("applies the chat's new access to a Codex send waiting on Sleep", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockWindows("main");
  mockIPC(() => new Promise(() => {}), { shouldMockEvents: true });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    const { default: App } = await import("../../../app/App");
    const chat = newSession("codex", "/repo", undefined, "full-access");
    const tab = newTab(chat.id);
    await act(async () => root.render(createElement(App, {
      history: [],
      resumed: { sessions: [chat], tabs: [tab], activeTabId: tab.id, projectCwd: chat.cwd },
    })));
    const adapter = getHarness("codex")!;
    let finish!: () => void;
    vi.spyOn(adapter, "stopSession").mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const send = vi.spyOn(adapter, "sendTurn").mockResolvedValue();
    const sleeping = sleepHarnessSession("codex", chat.id);
    const sending = sendHarnessTurn({
      harness: "codex", sessionId: chat.id, model: chat.model, cwd: chat.cwd, runtimeMode: "full-access",
      text: "hello", onEvent: vi.fn(),
    });
    await act(async () => {
      pane.mock.lastCall![0].onRuntimeModeChange(chat.id, "supervised");
      finish();
      await Promise.all([sleeping, sending]);
    });
    expect(send.mock.calls[0][0].runtimeMode).toBe("supervised");
  } finally {
    act(() => root.unmount());
    host.remove();
    resetHarnessIdlePark();
    resetAsleep();
    vi.restoreAllMocks();
    await new Promise((resolve) => setTimeout(resolve, 0));
    clearMocks();
    vi.unstubAllGlobals();
  }
}, 30_000);
