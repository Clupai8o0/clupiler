// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionReminders } from "../../notifications/hooks/useSessionReminders";
import type { SessionReminder } from "../../sessions/model/sessionReminders";
import { snoozeNeeds } from "../model/snooze";
import { endSnoozeOf, snoozes, subscribeSnoozes } from "../model/snoozeStore";
import { useSnoozeOpened } from "./useSnoozeOpened";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn() }));
vi.mock("../../settings/model/sounds", () => ({
  loadSoundsEnabled: () => false,
  SOUNDS_CHANGE_EVENT: "s",
  SOUNDS_KEY: "sounds",
}));
vi.mock("../../notifications/model/notifications", () => ({
  loadNotificationsEnabled: () => false,
  NOTIFICATIONS_CHANGE_EVENT: "n",
  NOTIFICATIONS_KEY: "notifications",
}));

let root: Root;
let stored: SessionReminder[];
let api: ReturnType<typeof useSessionReminders>;
let lit: string[];
let saving: () => Promise<void>;
let renders = 0;

const record = (sessionId: string, dueAt: number): SessionReminder => ({
  sessionId,
  dueAt,
  firedAt: null,
  title: "Work",
  harness: "codex",
  cwd: "/p",
});

function Harness({ active, focused }: { active: string; focused: boolean }) {
  renders++;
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
    if (command === "reminder_set") {
      stored = [
        ...stored.filter((item) => !args.sessionIds.includes(item.sessionId)),
        ...args.sessionIds.map((id: string) => record(id, args.dueAt)),
      ];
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
    await show("other", true);
    expect(lit).toEqual(["back"]);
    await show("back", true);
    expect(cleared()).toEqual(["back"]);
    expect(lit).toEqual([]);
    expect(api.reminders.map((item) => item.sessionId)).toEqual(["later"]);
  });

  it("ends a snooze, due or not, when the person picks the chat in the list", async () => {
    await show("other");
    await act(async () => endSnoozeOf("later"));
    expect(cleared()).toEqual(["later"]);
  });

  it("keeps a snooze that is not due when its chat is only shown again", async () => {
    await show("later", true);
    // A Mono's chat, another tab, a closed tab falling back: none is a pick.
    await show("mono-chat", true);
    await show("later", true);
    await show("other", true);
    await show("later", true);
    expect(cleared()).toEqual([]);
    expect(api.reminders.map((item) => item.sessionId)).toContain("later");
  });

  it("writes a snooze and a quick unsnooze in the order they were asked for", async () => {
    await show("other");
    let saved!: () => void;
    saving = () => new Promise<void>((resolve) => { saved = resolve; });
    await act(async () => {
      void api.schedule(["fresh"], Date.now() + 60_000);
      void api.cancel(["fresh"]);
    });
    await act(async () => saved());
    const writes = invoke.mock.calls
      .map(([command]) => command)
      .filter((command) => command === "reminder_set" || command === "reminder_clear");
    expect(writes).toEqual(["reminder_set", "reminder_clear"]);
    expect(stored.map((item) => item.sessionId)).not.toContain("fresh");
    expect(api.reminders.map((item) => item.sessionId)).not.toContain("fresh");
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

describe("a window between snoozes", () => {
  const reads = () => invoke.mock.calls.filter(([command]) => command === "reminder_list").length;
  const tick = (ms: number) => act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

  beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
  afterEach(() => vi.useRealTimers());

  it("asks the database nothing on its own while no chat is snoozed", async () => {
    stored = [];
    await show("other");
    const before = reads();
    const drawn = renders;
    await tick(95_000);
    expect(reads()).toBe(before);
    expect(renders).toBe(drawn);
  });

  it("does not redraw when a read finds the same snoozes", async () => {
    stored = [record("later", Date.now() + 3_600_000)];
    await show("other");
    // The first read is still on its way when the window is first drawn.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(api.reminders.map((item) => item.sessionId)).toEqual(["later"]);
    const before = reads();
    const drawn = renders;
    await tick(65_000);
    expect(reads()).toBeGreaterThan(before);
    expect(renders).toBe(drawn);
  });

  it("does not redraw when another window stores something unrelated", async () => {
    stored = [];
    await show("other");
    const drawn = renders;
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "monocode.somethingElse" }));
    });
    expect(renders).toBe(drawn);
  });
});
