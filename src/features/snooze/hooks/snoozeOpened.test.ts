// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionReminders } from "../../notifications/hooks/useSessionReminders";
import type { SessionReminder } from "../../sessions/model/sessionReminders";
import { snoozeNeeds } from "../model/snooze";
import { snoozes, subscribeSnoozes } from "../model/snoozeStore";
import { useSnoozeOpened } from "./useSnoozeOpened";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn() }));
vi.mock("../../settings/model/sounds", () => ({ loadSoundsEnabled: () => false, SOUNDS_CHANGE_EVENT: "s" }));
vi.mock("../../notifications/model/notifications", () => ({
  loadNotificationsEnabled: () => false,
  NOTIFICATIONS_CHANGE_EVENT: "n",
}));

let root: Root;
let stored: SessionReminder[];
let api: ReturnType<typeof useSessionReminders>;
let lit: string[];
let saving: () => Promise<void>;

const record = (sessionId: string, dueAt: number): SessionReminder => ({
  sessionId,
  dueAt,
  firedAt: null,
  title: "Work",
  harness: "codex",
  cwd: "/p",
});

function Harness({ active, focused }: { active: string; focused: boolean }) {
  api = useSessionReminders(async () => {}, () => saving(), []);
  const list = useSyncExternalStore(subscribeSnoozes, snoozes);
  lit = snoozeNeeds(list, Date.now()).map((item) => item.sessionId);
  useSnoozeOpened(active, focused);
  return null;
}

const show = (active: string, focused = false) =>
  act(async () => root.render(createElement(Harness, { active, focused })));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  saving = async () => {};
  stored = [record("back", 100), record("later", Date.now() + 3_600_000)];
  invoke.mockReset().mockImplementation(async (command: string, args: any = {}) => {
    if (command === "reminder_list") return stored.map((item) => ({ ...item }));
    if (command === "reminder_clear") {
      stored = stored.filter((item) => !args.sessionIds.includes(item.sessionId));
    }
  });
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const cleared = () =>
  invoke.mock.calls.filter(([command]) => command === "reminder_clear").map(([, args]) => args.sessionIds[0]);

describe("opening a snoozed chat", () => {
  it("clears the reminder and its needs-you item with it", async () => {
    await show("other");
    expect(lit).toEqual(["back"]);
    await show("back");
    expect(cleared()).toEqual(["back"]);
    expect(lit).toEqual([]);
    expect(api.reminders.map((item) => item.sessionId)).toEqual(["later"]);
  });

  it("ends a snooze that is not due yet when the chat is opened", async () => {
    await show("other");
    await show("later");
    expect(cleared()).toEqual(["later"]);
  });

  it("keeps the snooze of the chat that was already on screen", async () => {
    await show("later");
    await show("later", true);
    expect(cleared()).toEqual([]);
  });

  it("ends a back chat on screen in the focused window", async () => {
    await show("back", true);
    expect(cleared()).toEqual(["back"]);
  });

  it("takes the row at once, without waiting for the save", async () => {
    await show("other");
    saving = () => new Promise<void>(() => {});
    await act(async () => void api.schedule(["fresh"], Date.now() + 60_000));
    expect(api.reminders.map((item) => item.sessionId)).toContain("fresh");
    await act(async () => api.refresh());
    expect(api.reminders.map((item) => item.sessionId)).toContain("fresh");
  });

  it("does not retry on its own when ending one fails", async () => {
    const answer = invoke.getMockImplementation()!;
    let tries = 0;
    invoke.mockImplementation(async (command: string, args: any) => {
      if (command !== "reminder_clear") return answer(command, args);
      // Stops a runaway after a few goes, so a failure here ends.
      if (++tries < 5) throw new Error("disk full");
    });
    await show("back", true);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(tries).toBe(1);
  });
});
