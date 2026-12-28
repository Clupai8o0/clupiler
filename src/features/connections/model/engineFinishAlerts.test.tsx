// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notificationText, turnEndKey } from "../../notifications/model/notifications";
import { claimSharedAlert } from "../../notifications/model/sharedAlerts";
import { engineChatSession, type EngineChat } from "./engineChats";
import { useEngineFinishAlerts } from "./engineFinishAlerts";

const announce = vi.hoisted(() => vi.fn());
vi.mock("../../notifications/model/notifications", async (original) => ({
  ...(await original<typeof import("../../notifications/model/notifications")>()),
  announceSessionFinished: announce,
}));

const chat = (id: string, state: EngineChat["state"], patch: Partial<EngineChat> = {}): EngineChat =>
  ({ id, project: "remote://env/repo", cwd: "/repo", title: id, harness: "codex", state, ...patch });

let root: Root;
function Probe({ chats, open, alerts }: { chats: EngineChat[]; open?: string; alerts: boolean }) {
  useEngineFinishAlerts(chats, open, alerts);
  return null;
}
const show = (chats: EngineChat[], open?: string, alerts = true) =>
  act(() => root.render(createElement(Probe, { chats, open, alerts })));
const announced = () => announce.mock.calls.map(([session, visible]) => [session.id, visible]);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  announce.mockClear();
  localStorage.clear();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("announces a finished turn once, and says when the chat is on screen", () => {
  show([chat("old", "idle"), chat("a", "running"), chat("b", "needs"), chat("cut", "running"), chat("gone", "running")]);
  expect(announced()).toEqual([]);
  show([chat("old", "idle"), chat("a", "idle"), chat("b", "idle"), chat("cut", "interrupted")], "b");
  expect(announced()).toEqual([["a", false], ["b", true]]);
  show([chat("a", "idle"), chat("b", "idle"), chat("gone", "idle")]);
  expect(announced()).toHaveLength(2);
});

it("leaves it to the window that alerts, and does not repeat what that one sent", () => {
  const done = chat("a", "idle", { said: { at: 5, line: "" } });
  show([chat("a", "running")], undefined, false);
  show([done], undefined, false);
  expect(announced()).toEqual([]);
  claimSharedAlert("a|finished|5");
  show([done]);
  expect(announced()).toEqual([]);
});

it("sends what no window sent while the alerting one changed, but nothing old or deleted", () => {
  vi.useFakeTimers();
  try {
    show([chat("a", "running"), chat("b", "running"), chat("gone", "running")], undefined, false);
    show([chat("a", "idle"), chat("b", "running"), chat("gone", "running")], undefined, false);
    vi.advanceTimersByTime(11_000);
    show([chat("a", "idle"), chat("b", "idle"), chat("gone", "idle")], undefined, false);
    show([chat("a", "idle"), chat("b", "idle")]);
    expect(announced()).toEqual([["b", false]]);
  } finally {
    vi.useRealTimers();
  }
});

it("shows what the chat said, and tells two turns apart", () => {
  const first = engineChatSession(chat("a", "idle", { said: { at: 1, line: "Tests pass." } }));
  const second = engineChatSession(chat("a", "idle", { said: { at: 2, line: "Tests pass." } }));
  expect(notificationText(first, "finished")).toMatchObject({ subtitle: "a", body: "Tests pass." });
  expect(turnEndKey(first)).not.toBe(turnEndKey(second));
  const silent = engineChatSession(chat("a", "idle", { said: { at: 3, line: "" } }));
  expect(notificationText(silent, "finished").body).toBe("Codex finished");
});
