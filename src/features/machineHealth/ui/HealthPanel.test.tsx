// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerBuiltinHarnesses } from "../../../integrations/harness";
import { Modal } from "../../../shared/ui/Modal";
import { markAsleep, markAwake, resetAsleep } from "../../../integrations/harness/core/asleep";
import { orchestrator } from "../../orchestration/model/orchestration";
import { newSession } from "../../sessions/model/session";
import { closeHealthPanel, openHealthPanel } from "../model/healthPanelStore";
import type { HealthProcess } from "../model/healthRows";
import { readAppUsage, readProcesses } from "../model/processes";
import * as sleepModel from "../model/sleepChat";
import { asleepLabel } from "./AsleepMark";
import { HealthPanel } from "./HealthPanel";

vi.mock("../model/processes", () => ({ readProcesses: vi.fn(), readAppUsage: vi.fn() }));
const lowPower = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../power/model/powerMode", async (load) => ({
  ...await load<typeof import("../../power/model/powerMode")>(), powerSaving: lowPower,
}));

const MB = 1024 ** 2;
const app = { memoryBytes: 200 * MB, cpuPercent: 2.3 };
const proc = (sessionId: string, mb: number, agent = true): HealthProcess => ({
  sessionId, memoryBytes: mb * MB, cpuPercent: 6.2, agent, identity: sessionId, pid: mb, command: "agent",
});
const sessions = ["small", "large", "empty", "remote", "asleep"].map((id) => ({
  ...newSession("claude", "/repo"), id, title: "Chat " + id,
}));
const sleep: sleepModel.SleepChatDeps = {
  harnessOf: () => "claude",
  isWorking: (id) => id === "large",
  cwdOf: (id) => id === "remote" ? "remote://host/repo" : "/repo",
  stop: vi.fn(),
};
const onOpenChat = vi.fn();
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const row = (id: string) => document.querySelector<HTMLElement>(`[data-health-chat="${id}"]`)!;
const action = (id: string) => row(id).querySelector<HTMLButtonElement>("[data-health-sleep]");
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let root: ReturnType<typeof createRoot>;
let prior: HTMLButtonElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  registerBuiltinHarnesses();
  markAsleep("asleep");
  prior = document.body.appendChild(document.createElement("button"));
  prior.focus();
  root = createRoot(document.createElement("div"));
  lowPower.mockReturnValue(false);
  vi.mocked(readProcesses).mockResolvedValue([
    proc("small", 340), proc("large", 1024), proc("large#1", 205, false), proc("helper", 40),
  ]);
  vi.mocked(readAppUsage).mockResolvedValue(app);
  act(() => root.render(<HealthPanel sessions={sessions} sleep={sleep} onOpenChat={onOpenChat} />));
});

afterEach(() => {
  act(() => root.unmount());
  prior.remove();
  resetAsleep();
  closeHealthPanel();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens immediately, focuses inside, and stops reading on Escape or outside click", async () => {
  expect(dialog()).toBeNull();
  expect(readProcesses).not.toHaveBeenCalled();
  expect(readAppUsage).not.toHaveBeenCalled();
  let finish!: (processes: HealthProcess[]) => void;
  vi.mocked(readProcesses).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(openHealthPanel);
  expect(dialog()?.querySelector("h2")?.textContent).toBe("Machine health");
  expect(dialog()?.contains(document.activeElement)).toBe(true);
  expect(row("large").textContent).toContain("Chat large");
  expect(row("large").textContent).toContain("Working");
  expect(row("large").textContent?.match(/…/g)).toHaveLength(2);
  expect(action("large")).toBeNull();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(prior);
  await act(async () => { finish([proc("small", 900)]); });
  await tick(15_000);
  expect(readProcesses).toHaveBeenCalledOnce();
  await act(async () => openHealthPanel());
  expect(dialog()?.textContent).not.toContain("900 MB");
  const outside = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => { document.querySelector(".modal-backdrop")!.dispatchEvent(outside); });
  expect(outside.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(prior);
  expect(dialog()).toBeNull();
  await tick(15_000);
  expect(readAppUsage).toHaveBeenCalledTimes(2);
});

it("sums chat children, ranks chats, and keeps helpers and app out of the agent total", async () => {
  await act(async () => openHealthPanel());
  const rows = Array.from(dialog()!.querySelectorAll("li"));
  expect(rows.map((item) => item.dataset.healthChat ?? item.querySelector("span")?.textContent))
    .toEqual(["large", "small", "empty", "asleep", "remote", "Background helpers", "Clupiler"]);
  expect(dialog()?.textContent).toContain("2 agents, 1.5 GB");
  expect(row("large").textContent).toContain("1.2 GB");
  expect(row("large").textContent).toContain("12%");
  expect(action("large")?.textContent).toBe("Stop and sleep");
  expect(row("small").textContent).toContain("340 MB");
  expect(action("small")?.textContent).toBe("Sleep");
  expect(rows[5].textContent).toContain("40 MB");
  expect(rows[6].textContent).toContain("200 MB");
  expect(rows[6].textContent).toContain("2%");
  expect(row("empty").textContent).toContain("Idle");
  expect(row("empty").textContent).toContain("–");
  expect(row("remote").textContent).toContain("Not measured");
  expect(row("asleep").textContent).toContain("Asleep");
  expect(row("asleep").querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(asleepLabel);
  for (const id of ["empty", "remote", "asleep"]) {
    expect(action(id)).toBeNull();
  }
  expect(rows.slice(-2).some((item) => item.querySelector("button"))).toBe(false);
  act(() => row("small").querySelector("button")!.click());
  expect(onOpenChat).toHaveBeenCalledExactlyOnceWith("small");
  expect(dialog()).toBeNull();
});

it("lists idle chats without processes and distinguishes an empty window", async () => {
  vi.mocked(readProcesses).mockResolvedValue([]);
  await act(async () => openHealthPanel());
  expect(row("small").textContent).toContain("Idle");
  expect(row("small").textContent).not.toContain("0 MB");
  expect(row("small").textContent).toContain("–");
  expect(dialog()?.textContent).not.toContain("No chats are open.");
  expect(dialog()?.textContent).toContain("0 agents, –");
  act(() => root.render(<HealthPanel sessions={[]} sleep={sleep} onOpenChat={onOpenChat} />));
  expect(dialog()?.textContent).toContain("No chats are open.");
  expect(dialog()?.textContent).toContain("Clupiler");
});

it("keeps the last good numbers during failures and resumes in power saving", async () => {
  lowPower.mockReturnValue(true);
  await act(async () => openHealthPanel());
  vi.mocked(readProcesses).mockRejectedValueOnce(new Error()).mockResolvedValue([proc("small", 222)]);
  await tick(11_999);
  expect(readProcesses).toHaveBeenCalledOnce();
  await tick(1);
  const error = "Could not read the numbers. Trying again.";
  expect(dialog()?.textContent).toContain(error);
  expect(row("small").textContent).toContain("340 MB");
  vi.mocked(readAppUsage).mockRejectedValueOnce(new Error());
  await tick(12_000);
  expect(dialog()?.textContent).toContain(error);
  expect(dialog()?.textContent).toContain("200 MB");
  expect(dialog()?.textContent).toContain("1 agent, 222 MB");
  await tick(12_000);
  expect(dialog()?.textContent).not.toContain(error);
});

it("shows progress on the requested row until Sleep answers, even across a poll", async () => {
  let finish!: (result: "asleep") => void;
  const run = vi.spyOn(sleepModel, "sleepChat").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => openHealthPanel());
  act(() => action("large")!.click());
  expect(run).toHaveBeenCalledExactlyOnceWith("large", sleep);
  expect(action("large")?.textContent).toBe("Sleeping…");
  expect(action("large")?.disabled).toBe(true);
  vi.mocked(readProcesses).mockResolvedValue([proc("small", 340)]);
  await tick(3000);
  expect(action("large")?.textContent).toBe("Sleeping…");
  await act(async () => { markAsleep("large"); finish("asleep"); });
  expect(row("large").textContent).toContain("Asleep");
  expect(action("large")).toBeNull();
  expect(onOpenChat).not.toHaveBeenCalled();
});

it("gives a brief retry message on the affected chat", async () => {
  vi.spyOn(sleepModel, "sleepChat").mockResolvedValue("still-working");
  await act(async () => openHealthPanel());
  await act(async () => action("small")!.click());
  expect(row("small").textContent).toContain("Still working. Try Stop first.");
  expect(row("large").textContent).not.toContain("Still working");
  await tick(4500);
  expect(dialog()?.textContent).not.toContain("Still working");
  expect(action("small")?.disabled).toBe(false);
});

it("does not stop work that started while the button still said Sleep", async () => {
  const run = vi.spyOn(sleepModel, "sleepChat").mockResolvedValue("asleep");
  const isWorking = vi.spyOn(sleep, "isWorking");
  await act(async () => openHealthPanel());
  expect(action("small")?.textContent).toBe("Sleep");
  isWorking.mockReturnValue(true);
  await act(async () => action("small")!.click());
  expect(run).not.toHaveBeenCalled();
  expect(row("small").textContent).toContain("Still working. Try Stop first.");
});

it("unlocks the row if Stop fails and lets the person try again", async () => {
  vi.spyOn(sleepModel, "sleepChat").mockRejectedValueOnce(new Error("Stop failed"));
  await act(async () => openHealthPanel());
  await act(async () => action("large")!.click());
  expect(row("large").textContent).toContain("Could not sleep this chat. Try again.");
  expect(action("large")?.disabled).toBe(false);
});

it("counts agent roots, including two in one chat, and drops old readings on sleep", async () => {
  vi.mocked(readProcesses).mockResolvedValue([
    proc("small#1", 100), proc("small#2", 200), proc("small#2", 25, false),
  ]);
  await act(async () => openHealthPanel());
  expect(dialog()?.textContent).toContain("2 agents, 325 MB");
  act(() => markAsleep("small"));
  expect(row("small").textContent).not.toContain("325 MB");
  expect(dialog()?.textContent).toContain("0 agents, –");
});

it("keeps Tab within the dialog, including after its last button disappears", async () => {
  await act(async () => openHealthPanel());
  const first = document.activeElement;
  const last = row("remote").querySelector("button")!;
  function tab(shiftKey: boolean) {
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true, shiftKey });
    document.activeElement!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  tab(true);
  expect(document.activeElement).toBe(last);
  tab(false);
  expect(document.activeElement).toBe(first);
  act(() => root.render(<HealthPanel sessions={[]} sleep={sleep} onOpenChat={onOpenChat} />));
  tab(false);
  expect(document.activeElement).toBe(first);
});

it("keeps focus inside when the composer behind the panel tries to take it", async () => {
  await act(async () => openHealthPanel());
  prior.focus();
  expect(dialog()?.contains(document.activeElement)).toBe(true);
});

it("keeps focus inside when a focused agent exits between reads", async () => {
  await act(async () => openHealthPanel());
  action("small")!.focus();
  vi.mocked(readProcesses).mockResolvedValue([]);
  await tick(3000);
  expect(action("small")).toBeNull();
  expect(dialog()?.contains(document.activeElement)).toBe(true);
});

it("measures a lead without offering to stop its workers", async () => {
  vi.spyOn(orchestrator, "run").mockImplementation((id) => id === "large" ? {
    version: 2, leadId: id, cwd: "/repo", status: "active", allowedHarnesses: ["claude"],
    maxWorkers: 2, cli: "agent", tasks: [], continuations: 0, requests: {},
  } : undefined);
  await act(async () => openHealthPanel());
  expect(row("large").textContent).toContain("Working");
  expect(row("large").textContent).toContain("1.2 GB");
  expect(action("large")).toBeNull();
  expect(dialog()?.textContent).toContain("2 agents, 1.5 GB");
});

it("keeps focus on the chat and forgets a stopped process even after a quick wake", async () => {
  vi.spyOn(sleepModel, "sleepChat").mockImplementation(async (id) => {
    markAsleep(id);
    return "asleep" as const;
  });
  await act(async () => openHealthPanel());
  const button = action("small")!;
  button.focus();
  await act(async () => button.click());
  expect(document.activeElement).toBe(row("small").querySelector("button"));
  act(() => markAwake("small"));
  expect(row("small").textContent).not.toContain("340 MB");
  expect(action("small")).toBeNull();
  vi.mocked(readProcesses).mockResolvedValue([proc("small", 123)]);
  await tick(3000);
  expect(row("small").textContent).toContain("123 MB");
});

it("drops a sample started before a sleep, even if it arrives after the wake", async () => {
  let finish!: (processes: HealthProcess[]) => void;
  vi.mocked(readProcesses).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(openHealthPanel);
  await act(async () => {
    markAsleep("small");
    markAwake("small");
    finish([proc("small", 123), proc("large", 400)]);
  });
  expect(action("small")).toBeNull();
  expect(row("large").textContent).toContain("400 MB");
});

it("opens the mounted Inbox discussion and counts closed ones as helpers", async () => {
  const ask = { key: "one", title: "One", provider: "github" as const, url: "" };
  const chats = sessions.slice(0, 2).map((chat) => ({ ...chat, inboxAsk: { ...ask, key: chat.id } }));
  const openInbox = vi.fn();
  const focusPane = vi.fn();
  const navigate = vi.fn();
  act(() => root.render(<HealthPanel sessions={chats} sleep={sleep} onOpenChat={onOpenChat}
    inboxAskId="large" onOpenInbox={openInbox} onFocusPane={focusPane} onNavigate={navigate} />));
  await act(async () => openHealthPanel());
  expect(row("small")).toBeNull();
  expect(dialog()?.textContent).toContain("380 MB");
  act(() => row("large").querySelector("button")!.click());
  expect(openInbox).toHaveBeenCalledOnce();
  expect(focusPane).toHaveBeenCalledWith("large");
  expect(navigate).toHaveBeenCalledOnce();
  expect(onOpenChat).not.toHaveBeenCalled();
});

it("moves focus from a launched chat to its already open Mono", async () => {
  const focusPane = vi.fn();
  act(() => root.render(<HealthPanel sessions={sessions} sleep={sleep} onOpenChat={onOpenChat}
    monoViewId="small" onFocusPane={focusPane} />));
  await act(async () => openHealthPanel());
  act(() => row("small").querySelector("button")!.click());
  expect(focusPane).toHaveBeenCalledWith("small");
  expect(dialog()).toBeNull();
});

it("leaves focus with the destination when moving to another pane", async () => {
  const refocused = vi.fn();
  prior.addEventListener("focus", refocused);
  await act(async () => openHealthPanel());
  act(() => row("small").querySelector("button")!.click());
  expect(onOpenChat).toHaveBeenCalledWith("small");
  expect(refocused).not.toHaveBeenCalled();
});

it("keeps a habit run out of chat navigation", async () => {
  const habit = { ...sessions[0], ephemeral: true };
  act(() => root.render(<HealthPanel sessions={[habit]} sleep={sleep} onOpenChat={onOpenChat} />));
  await act(async () => openHealthPanel());
  expect(row("small")).toBeNull();
  expect(dialog()?.textContent).toContain("Background helpers");
});

it("does not reuse an idle button for Stop after a turn starts", async () => {
  await act(async () => openHealthPanel());
  const idle = action("small")!;
  vi.spyOn(sleep, "isWorking").mockReturnValue(true);
  await tick(3000);
  expect(action("small")?.textContent).toBe("Stop and sleep");
  expect(idle.isConnected).toBe(false);
});

it("leaves an earlier dialog open on Escape", async () => {
  const dismissOther = vi.fn();
  act(() => root.render(<>
    <HealthPanel sessions={sessions} sleep={sleep} onOpenChat={onOpenChat} />
    <Modal title="Running work" onClose={dismissOther}>Work</Modal>
  </>));
  await act(async () => openHealthPanel());
  act(() => { document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  ); });
  expect(dismissOther).not.toHaveBeenCalled();
  expect(document.querySelector(".health-panel")).toBeNull();
});

it("leaves Escape to a dialog opened above it", async () => {
  await act(async () => openHealthPanel());
  // The command palette can open over the panel and takes the focus.
  const above = document.createElement("div");
  above.setAttribute("role", "dialog");
  const field = document.createElement("input");
  above.append(field);
  document.body.append(above);
  field.focus();
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  act(() => { field.dispatchEvent(escape); });
  above.remove();
  expect(escape.defaultPrevented).toBe(false);
  expect(document.querySelector(".health-panel")).not.toBeNull();
});

it("does not claim zero running agents on platforms without native process tracking", async () => {
  vi.mocked(readAppUsage).mockResolvedValue(null);
  vi.mocked(readProcesses).mockResolvedValue([]);
  await act(async () => openHealthPanel());
  expect(row("large").textContent).toContain("Not measured");
  expect(dialog()?.textContent).not.toContain("0 agents");
});
