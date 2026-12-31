// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberRemoteSession } from "./connections";
import { engineChatSession, useEngineChatWork, type EngineChat, type EngineChatWork } from "./engineChats";

const chat = (id: string, state: EngineChat["state"], patch: Partial<EngineChat> = {}): EngineChat =>
  ({ id, project: "remote://env/repo", cwd: "/repo", title: id, harness: "codex", state, ...patch });

const TABS = [{ id: "tab", cwd: "remote://env/repo" }, { id: "local", cwd: "/repo" }];

let root: Root;
let work: EngineChatWork;
let props: { chats: EngineChat[]; active?: string; clear: number };

function Probe({ chats, active, clear }: typeof props) {
  work = useEngineChatWork(chats, TABS, active, clear);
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

it("says whether the chat in a tab works, though a hidden tab stops reading it", () => {
  rememberRemoteSession("tab", "a");
  show({ chats: [chat("a", "running")] });
  expect([...work.working]).toEqual([["tab", true]]);
  show({ chats: [chat("a", "idle", { background: 1, waiting: true })] });
  expect([...work.working]).toEqual([["tab", false]]);
  expect([...work.waitingTabs]).toEqual([["tab", true]]);
  show({ chats: [chat("a", "idle", { background: 1 })] });
  expect([...work.working]).toEqual([["tab", true]]);
  show({ chats: [chat("a", "needs", { background: 1 })] });
  expect([...work.working]).toEqual([["tab", false]]);
  show({ chats: [chat("a", "idle")] });
  expect([...work.working]).toEqual([["tab", false]]);
});

it("shows a finished chat as done while only a command runs behind it", () => {
  show({ chats: [chat("a", "running")] });
  show({ chats: [chat("a", "idle", { background: 1, waiting: true })] });
  expect(work.agents).toMatchObject([{ activity: "Done", done: true }]);
  show({ clear: 1 });
  expect(work.agents).toMatchObject([{ done: false, waiting: true }]);
});

it("counts a reply once while the project still has work", () => {
  show({ chats: [chat("a", "running")] });
  show({ chats: [chat("a", "idle", { background: 2 })] });
  expect([...work.doneIds]).toEqual(["a"]);
  expect(work.agents).toMatchObject([{ activity: "Working", done: false }]);
  show({ clear: 1 });
  expect(work.doneIds.size).toBe(0);
  expect(work.agents).toHaveLength(1);
  show({ chats: [chat("a", "idle")] });
  expect(work.doneIds.size).toBe(0);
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

it("lists chats that wait for the user, with what they ask", () => {
  show({ chats: [
    chat("a", "needs", { asks: { kind: "approval", requestId: 4, runId: "r1", line: "Run ls?" } }),
    chat("b", "needs", { asks: { kind: "question", requestId: 2, runId: "r2", line: "" }, cwd: "/other" }),
    chat("c", "running"),
  ] });
  expect(work.waiting).toMatchObject([
    { id: "a", cwd: "/repo", blocks: [{ text: "Run ls?", approval: { requestId: 4 } }] },
    { id: "b", cwd: "/other", pendingQuestion: { requestId: 2 } },
  ]);
  expect([...work.runs]).toEqual([["a", "r1"], ["b", "r2"]]);
  expect(work.agents[1]).toMatchObject({ needsApproval: true, activity: "Waiting for you" });
  expect(work.agents[0]).toMatchObject({ needsApproval: true, done: false, activity: "Run ls?" });
  // Answering it is not finishing it.
  show({ chats: [chat("a", "running")] });
  expect(work.waiting).toEqual([]);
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

it("matches a tab to the engine chat it shows, not to a chat of another machine", () => {
  rememberRemoteSession("tab", "elsewhere");
  show({ active: "tab", chats: [chat("a", "running")] });
  expect(work.tabs.size).toBe(0);
  act(() => rememberRemoteSession("tab", "a"));
  expect([...work.tabs]).toEqual([["tab", "a"]]);
});

it("reads as a session without a request when nothing waits", () => {
  const session = engineChatSession(chat("a", "idle"));
  expect(session).toMatchObject({ id: "a", title: "a", harness: "codex", blocks: [] });
  expect(session.pendingQuestion).toBeUndefined();
});
