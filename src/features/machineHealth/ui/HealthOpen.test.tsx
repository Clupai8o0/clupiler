// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UsageFooter } from "../../../app/shell/UsageFooter";
import { FilePicker } from "../../files/ui/FilePicker";
import { createMono, removeMono, saveMonoSessionId } from "../../monos/model/mono";
import { newSession } from "../../sessions/model/session";
import { resolveAppShortcut } from "../../settings/model/appShortcuts";
import { KEYBINDINGS, saveKeybindingOverride } from "../../settings/model/settings";
import { newTab } from "../../workspace/model/layout";
import { MOD, SHIFT } from "../../../platform/tauri/platform";
import { closeHealthPanel, useHealthPanelOpen } from "../model/healthPanelStore";

vi.mock("../../workspace/ui/PaneTree", () => ({
  PaneTree: ({ composerFocusToken }: { composerFocusToken: number }) => <div data-focus-token={composerFocusToken} />,
}));
vi.mock("../../settings/ui/SettingsView", () => ({ SettingsView: () => <div data-test-settings /> }));
vi.mock("../../sessions/ui/SessionPane", () => ({ SessionPane: () => null }));
vi.mock("../../../app/shell/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("../../terminal/ui/ProjectTerminalDock", () => ({ ProjectTerminalDock: () => null }));

const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const chord = { key: "E", code: "KeyE", metaKey: true, shiftKey: true };
const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

function Reader() {
  return useHealthPanelOpen() ? "open" : "closed";
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  act(() => root.unmount());
  closeHealthPanel();
  host.remove();
  localStorage.clear();
  await new Promise((resolve) => setTimeout(resolve, 0));
  clearMocks();
  vi.unstubAllGlobals();
});

it("opens from the icon beside the pressure slot", () => {
  act(() => root.render(<><UsageFooter providers={[]} pressureSlot={vi.fn()} /><Reader /></>));
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Machine health"]');
  expect(button?.title).toBe("Machine health");
  act(() => button!.click());
  expect(host.textContent).toContain("open");
});

it("runs the palette action itself and returns focus to the previous control", () => {
  const onRunAction = vi.fn();
  const onClose = vi.fn();
  const prior = document.body.appendChild(document.createElement("button"));
  prior.focus();
  try {
    act(() => root.render(<>
      <FilePicker open cwd="~" initialQuery="> health" onOpenFile={vi.fn()}
        onRunAction={onRunAction} onClose={onClose} />
      <Reader />
    </>));
    const action = document.querySelector('[data-file-picker] [role="option"]');
    expect(action?.textContent).toContain("Machine health");
    expect(action?.textContent).toContain(`${MOD}${SHIFT}E`);
    act(() => { document.querySelector("[data-file-picker] input")!.dispatchEvent(key({ key: "Enter" })); });
    expect(host.textContent).toBe("open");
    expect(onRunAction).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(prior);
  } finally {
    prior.remove();
  }
});

it("lists a unique, rebindable shortcut and ignores composition", () => {
  const command = "App: Machine health";
  expect(KEYBINDINGS.filter((row) => row.keys === `${MOD}${SHIFT}E`)).toEqual([
    { command, keys: `${MOD}${SHIFT}E`, when: "Always" },
  ]);
  expect(resolveAppShortcut(key(chord))).toBe(command);
  expect(resolveAppShortcut(key({ ...chord, isComposing: true }))).toBeNull();
  saveKeybindingOverride(command, { shortcut: "Option+KeyE" });
  expect(resolveAppShortcut(key(chord))).toBeNull();
  expect(resolveAppShortcut(key({ key: "e", code: "KeyE", altKey: true }))).toBe(command);
  saveKeybindingOverride(command, { disabled: true });
  expect(resolveAppShortcut(key(chord))).toBeNull();
});

it("toggles the mounted panel even without pressure and ignores key repeat", async () => {
  mockWindows("main");
  mockIPC(() => new Promise(() => {}), { shouldMockEvents: true });
  const { default: App } = await import("../../../app/App");
  const chat = { ...newSession("claude", "/repo"), title: "Check memory" };
  const closed = { ...newSession("claude", "remote://host/repo"), title: "Closed remote" };
  const tab = newTab(chat.id);
  await act(async () => root.render(<App history={[]} resumed={{
    sessions: [chat, closed], tabs: [tab], activeTabId: tab.id, projectCwd: chat.cwd,
  }} />));
  const press = (repeat = false) => act(() => { window.dispatchEvent(key({ ...chord, repeat })); });
  press();
  expect(document.querySelector(".health-panel")?.textContent).toContain(chat.title);
  expect(document.querySelector(".health-panel")?.textContent).not.toContain(closed.title);
  press(true);
  expect(document.querySelector(".health-panel")).not.toBeNull();
  press();
  expect(document.querySelector(".health-panel")).toBeNull();
  act(() => { window.dispatchEvent(key({ ...chord, key: "P", code: "KeyP" })); });
  const input = document.querySelector("[data-file-picker] input");
  expect(input).not.toBeNull();
  press();
  expect(document.querySelector(".health-panel")).not.toBeNull();
  act(() => { window.dispatchEvent(key({ key: "Escape" })); });
  expect(document.querySelector(".health-panel")).toBeNull();
  expect(document.activeElement).toBe(input);
  const focusToken = () => host.querySelector("[data-focus-token]")?.getAttribute("data-focus-token");
  const before = focusToken();
  press();
  act(() => document.querySelector<HTMLButtonElement>("[data-health-chat] button")!.click());
  expect(document.querySelector("[data-file-picker]")).toBeNull();
  expect(focusToken()).not.toBe(before);
}, 30_000);

it("leaves Settings when choosing a Mono from the panel", async () => {
  mockWindows("main");
  mockIPC(() => new Promise(() => {}), { shouldMockEvents: true });
  const { default: App } = await import("../../../app/App");
  const chat = newSession("claude", "/repo");
  const monoChat = newSession("claude", "/repo");
  const mono = createMono([chat.cwd]);
  saveMonoSessionId(mono.id, monoChat.id);
  const tab = newTab(chat.id);
  try {
    await act(async () => root.render(<App history={[]} resumed={{
      sessions: [chat, monoChat], tabs: [tab], activeTabId: tab.id, projectCwd: chat.cwd,
    }} />));
    await act(async () => { window.dispatchEvent(key({ key: ",", code: "Comma", metaKey: true })); });
    expect(host.querySelector("[data-test-settings]")).not.toBeNull();
    act(() => { window.dispatchEvent(key(chord)); });
    await act(async () => document.querySelector<HTMLButtonElement>(`[data-health-chat="${monoChat.id}"] button`)!.click());
    expect(host.querySelector("[data-test-settings]")).toBeNull();
  } finally {
    act(() => { removeMono(mono.id); });
  }
}, 30_000);
