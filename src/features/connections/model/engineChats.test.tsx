// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberRemoteSession } from "./connections";
import { useEngineChatWork, type EngineChat, type EngineChatWork } from "./engineChats";

const chat = (id: string, state: EngineChat["state"], patch: Partial<EngineChat> = {}): EngineChat =>
  ({ id, cwd: "/repo", title: id, harness: "codex", state, ...patch });

let root: Root;
let work: EngineChatWork;
let props: { chats: EngineChat[]; active?: string; clear: number };

function Probe({ chats, active, clear }: typeof props) {
  work = useEngineChatWork(chats, active, clear);
  return null;
}
const show = (next: Partial<typeof props>) => {
  props = { ...props, ...next };
  act(() => root.render(createElement(Probe, props)));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  props = { chats: [], clear: 0 };
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("marks a phone chat as working, then done until its tab is looked at", () => {
  show({ chats: [chat("old", "idle"), chat("a", "running")] });
  expect(work.agents).toMatchObject([{ id: "a", cwd: "/repo", activity: "Working", needsApproval: false, done: false }]);
  show({ chats: [chat("old", "idle"), chat("a", "idle")] });
  expect(work.agents).toMatchObject([{ id: "a", done: true }]);
  expect([...work.doneIds]).toEqual(["a"]);
  rememberRemoteSession("tab", "a");
  show({ active: "tab" });
  expect(work.agents).toEqual([]);
  expect(work.doneIds.size).toBe(0);
  show({ active: undefined });
  expect(work.agents).toEqual([]);
});

it("clears the check when the open tab moves to the finished chat", () => {
  rememberRemoteSession("tab", "a");
  show({ active: "tab", chats: [chat("a", "idle"), chat("b", "running")] });
  show({ chats: [chat("a", "idle"), chat("b", "idle")] });
  expect([...work.doneIds]).toEqual(["b"]);
  act(() => rememberRemoteSession("tab", "b"));
  expect(work.doneIds.size).toBe(0);
});

it("counts chats that wait for the user per folder", () => {
  show({ chats: [
    chat("a", "needs", { asks: "Run ls?" }), chat("b", "needs"), chat("c", "needs", { cwd: "/other" }),
  ] });
  expect([...work.needs]).toEqual([["/repo", 2], ["/other", 1]]);
  expect(work.agents[0]).toMatchObject({ needsApproval: true, done: false, activity: "Run ls?" });
  // Answering it is not finishing it.
  show({ chats: [chat("a", "running")] });
  expect(work.needs.size).toBe(0);
  expect(work.agents).toMatchObject([{ id: "a", needsApproval: false, done: false }]);
});

it("gives no check to a chat that finished on screen, was cut off, deleted or cleared", () => {
  rememberRemoteSession("tab", "seen");
  show({ active: "tab", chats: [chat("seen", "running"), chat("cut", "running"), chat("gone", "running"), chat("d", "running")] });
  show({ chats: [chat("seen", "idle"), chat("cut", "interrupted"), chat("d", "idle")] });
  expect([...work.doneIds]).toEqual(["d"]);
  // Taken out of the archive, it is an old chat, not one that just finished.
  show({ chats: [chat("seen", "idle"), chat("cut", "idle"), chat("gone", "idle"), chat("d", "idle")] });
  expect([...work.doneIds]).toEqual(["d"]);
  show({ clear: 1 });
  expect(work.agents).toEqual([]);
});
