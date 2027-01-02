// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { message } from "@tauri-apps/plugin-dialog";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Sidebar } from "../../../app/shell/Sidebar";
import { TitleBar, titleTabsEqual } from "../../../app/shell/TitleBar";
import { markAsleep, markAwake, resetAsleep } from "../../../integrations/harness/core/asleep";
import { registerHarness, resetHarnessIdlePark, sendHarnessTurn } from "../../../integrations/harness/core/registry";
import { orchestrator } from "../../orchestration/model/orchestration";
import { newSession } from "../../sessions/model/session";
import * as chatTurns from "../../sessions/runtime/chatTurns";
import type { SessionRuntime } from "../../sessions/runtime/runtimeTypes";
import { saveSidebarDensity } from "../../settings/model/appearance";
import { useSleepChatDeps } from "../hooks/useSleepChatDeps";

vi.mock("../../../app/shell/WindowControls", () => ({ WindowControls: () => null }));
vi.mock("../../../app/shell/SidebarUpdate", () => ({ SidebarUpdateFooter: () => null }));
vi.mock("../../files/ui/FileTree", () => ({ FileTree: () => null }));
vi.mock("../../source-control/hooks/useProjectDiffStats", () => ({ useProjectDiffStats: () => null }));
vi.mock("../../source-control/hooks/useGitFileStatuses", () => ({
  useGitFileStatuses: () => ({ files: new Map(), dirs: new Map() }),
}));
vi.mock("../../connections/model/localEngineSessions", () => ({
  useLocalEngineSessions: () => ({ sessions: [], loaded: true, pending: false }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(async () => {}) }));

const label = "Asleep. The next message wakes it.";
const moon = `[role="img"][aria-label="${label}"]`;
const row = '[data-session-card="chat"]';
const tab = '[data-title-tab-id="other"] [data-title-tab]';
const chat = {
  ...newSession("claude", "/work/project"), id: "chat", title: "Example",
  createdAt: Date.now(), updatedAt: Date.now(),
};
const sessions = { current: [chat] };
const engineChats = { current: [] };
const stop = vi.fn(() => { chat.busy = false; });
const stopAgent = vi.fn(async () => {});
let host: HTMLDivElement;
let root: Root;

function Shell({ ids = ["chat"] }: { ids?: string[] }) {
  const sleep = useSleepChatDeps(sessions, engineChats, stop);
  const titleTab = {
    project: "project", more: [], sessionCount: 1, harnesses: [chat.harness],
    busyHarnesses: [], files: [],
  };
  return (
    <>
      <Sidebar cwd={chat.cwd} open sessions={[chat]} busySessionIds={new Set(chat.busy ? ["chat"] : [])}
        approvalSessionIds={new Set()} activeSessionId="chat" status="idle" pending={false}
        tab="sessions" filesSearchOpen={false} onSelectSession={vi.fn()} onOpenFile={vi.fn()}
        onTabChange={vi.fn()} onFilesSearchOpenChange={vi.fn()} sleep={sleep} />
      <TitleBar tabs={[
        { ...titleTab, id: "active", title: "Active", sessionIds: ["another"] },
        { ...titleTab, id: "other", title: "Other", sessionIds: ids, sessionCount: ids.length },
      ]} activeId="active" cwd={chat.cwd} onToggleSidebar={vi.fn()} onSelect={vi.fn()}
        onClose={vi.fn()} onCloseMany={vi.fn()} onReorder={vi.fn()} sleep={sleep} />
    </>
  );
}

function open(selector: string, keyboard = false) {
  const target = host.querySelector(selector)!;
  act(() => {
    target.dispatchEvent(keyboard
      ? new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true })
      : new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((button) => /^(Sleep|Stop and sleep)$/.test(button.textContent ?? ""));
}

const send = () => sendHarnessTurn({
  sessionId: chat.id, harness: chat.harness, model: chat.model, cwd: chat.cwd,
  runtimeMode: chat.runtimeMode, text: "hello", onEvent: vi.fn(),
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  chat.busy = false;
  chat.pendingSwitch = undefined;
  registerHarness({
    id: "claude", live: true, stopSession: stopAgent,
    async sendTurn() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetHarnessIdlePark();
  resetAsleep();
  localStorage.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["compact", "comfortable"] as const)("sleeps from the %s row and wakes both marks on send", async (density) => {
  saveSidebarDensity(density);
  await send();
  await act(async () => root.render(<Shell />));
  const item = open(row);
  expect(item?.textContent).toBe("Sleep");
  await act(async () => item!.click());
  expect(stop).not.toHaveBeenCalled();
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("chat");
  for (const target of [row, tab]) {
    expect(host.querySelector(`${target} ${moon}`)?.getAttribute("title")).toBe(label);
  }
  expect(host.querySelectorAll(moon)).toHaveLength(2);
  expect(open(row)).toBeUndefined();
  await act(async () => send());
  expect(host.querySelector(moon)).toBeNull();
});

it("stops and sleeps only the chat in the right-clicked tab", async () => {
  chat.busy = true;
  await act(async () => root.render(<Shell />));
  const item = open(tab);
  expect(item?.textContent).toBe("Stop and sleep");
  await act(async () => item!.click());
  expect(stop).toHaveBeenCalledExactlyOnceWith("chat");
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("chat");
  expect(open(tab)).toBeUndefined();
});

it("opens the tab menu from the keyboard and hides Sleep for a cold chat", async () => {
  await act(async () => root.render(<Shell />));
  expect(open(tab, true)).toBeUndefined();
});

it("leaves a chat awake if the runtime could not confirm Stop", async () => {
  chat.busy = true;
  const stopped = vi.fn(async () => { throw new Error("exit not confirmed"); });
  vi.spyOn(chatTurns, "chatRuntime").mockReturnValue({ stopped } as unknown as SessionRuntime);
  await act(async () => root.render(<Shell />));
  const item = open(tab);
  await act(async () => item!.click());
  await vi.waitFor(() => expect(message).toHaveBeenCalledWith("Could not put this chat to sleep.", { kind: "error" }));
  expect(stopped).toHaveBeenCalledOnce();
  expect(stopAgent).not.toHaveBeenCalled();
  expect(host.querySelector(moon)).toBeNull();
});

it("keeps the Sleep slot when the idle timer disappears under the pointer", async () => {
  await send();
  await act(async () => root.render(<Shell />));
  const item = open(tab, true);
  resetHarnessIdlePark();
  chat.busy = true;
  await act(async () => root.render(<Shell />));
  expect(item?.isConnected).toBe(true);
  expect(item?.textContent).toBe("Sleep");
  expect(item?.disabled).toBe(true);
});

it("does not stop a chat that went cold while the menu was open", async () => {
  await send();
  await act(async () => root.render(<Shell />));
  const item = open(tab);
  resetHarnessIdlePark();
  await act(async () => item!.click());
  expect(stopAgent).not.toHaveBeenCalled();
  expect(host.querySelector(moon)).toBeNull();
});

it.each([true, false])("does not cancel new work while idle Sleep was open (rerender %s)", async (rerender) => {
  await send();
  await act(async () => root.render(<Shell />));
  const item = open(tab, true);
  expect(item?.textContent).toBe("Sleep");
  chat.busy = true;
  if (rerender) {
    await act(async () => root.render(<Shell />));
  }
  await act(async () => item!.click());
  expect(stop).not.toHaveBeenCalled();
  expect(stopAgent).not.toHaveBeenCalled();
  expect(message).toHaveBeenCalledWith("This chat is still working.", { kind: "info" });
});

it("does not offer Stop during a handoff from OpenCode", async () => {
  chat.busy = true;
  chat.pendingSwitch = { from: "opencode", fromModel: "old", fromSettings: {} };
  await act(async () => root.render(<Shell />));
  expect(open(tab)).toBeUndefined();
});

it("does not offer to stop a lead when Stop would cancel its workers", async () => {
  chat.busy = true;
  vi.spyOn(orchestrator, "run").mockReturnValue({
    version: 2, leadId: chat.id, cwd: chat.cwd, status: "active", allowedHarnesses: ["claude"],
    maxWorkers: 2, cli: "agent", tasks: [], continuations: 0, requests: {},
  });
  await act(async () => root.render(<Shell />));
  expect(open(tab)).toBeUndefined();
});

it("reports a failed stop without showing a moon", async () => {
  await send();
  stopAgent.mockRejectedValueOnce(new Error("cannot stop"));
  await act(async () => root.render(<Shell />));
  const item = open(row);
  await act(async () => item!.click());
  expect(message).toHaveBeenCalledWith("Could not put this chat to sleep.", { kind: "error" });
  expect(host.querySelector(moon)).toBeNull();
});

it("marks a split tab once without offering an ambiguous action", async () => {
  await send();
  markAsleep("second");
  await act(async () => root.render(<Shell ids={["chat", "second"]} />));
  expect(host.querySelectorAll(`${tab} ${moon}`)).toHaveLength(1);
  expect(open(tab)).toBeUndefined();
  act(() => markAwake("second"));
  expect(host.querySelector(moon)).toBeNull();
});

it("refreshes a tab when a different chat has the same title and agent", () => {
  const first = {
    id: "tab", project: "project", title: "Chat", more: [], sessionCount: 1,
    sessionIds: ["a"], harnesses: [chat.harness], busyHarnesses: [], files: [],
  };
  expect(titleTabsEqual([first], [{ ...first, sessionIds: ["a"] }])).toBe(true);
  expect(titleTabsEqual([first], [{ ...first, sessionIds: ["b"] }])).toBe(false);
});
