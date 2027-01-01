// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useModelRunExpiry } from "../../../app/hooks/useModelRunExpiry";
import { WindowModelRuns } from "../../sessions/data/sessionCache";
import type { HostCommand, RemoteMachine, WindowCommand } from "../../connections/model/protocol";
import { rememberRemoteProject } from "../../connections/model/remoteProjects";
import { archiveProject, loadArchivedProjects, loadRecents, rememberProject, savePinnedProjects } from "../../projects/model/recents";
import { archiveFromPhone } from "./projectArchive";
import { notifyTabGroupLogosChanged, saveTabGroupLabel } from "../../workspace/model/tabGroups";
import { ensureRuntime, loadRuntimeState, resetRuntimes, type AppTurnHooks } from "../../sessions/runtime/appRuntimes";
import type { TurnSink } from "../../sessions/runtime/runtimeTypes";
import { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { resetChatOwnership } from "../../sessions/owner/chatOwnership";
import { RUNS_IN_ANOTHER_WINDOW } from "../../sessions/owner/chatOwnershipTauri";
import { watchChat } from "../../sessions/owner/testing/watchChat";
import type { Session } from "../../sessions/model/session";
import { flushSessionWrites, listSessionsByProject, peekSession, type SessionSummary } from "../../sessions/data/sessionStore";
import { PhoneHubSettings } from "../ui/PhoneHubSettings";
import { usePhoneHub } from "./usePhoneHub";
import { configurePhoneHub } from "./settings";
import type { HubEntry } from "./phoneHub";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../platform/tauri/platform", () => ({
  IS_MAC: true, IS_WIN: false, IS_LINUX: false, MOD: "⌘", ALT: "⌥", SHIFT: "⇧",
}));
vi.mock("../../sessions/data/sessionStore", () => ({
  flushSessionWrites: vi.fn(), listSessionsByProject: vi.fn(), peekSession: vi.fn(),
}));
const local = { id: "local-engine", name: "Local", endpoint: "", environmentId: "local" };
const hub = { id: "hub", name: "Vivobook", endpoint: "", environmentId: "remote" };
const row: SessionSummary = {
  id: "live", cwd: "/work/live", model: "test", title: "Live", runtimeMode: "supervised",
  harness: "claude", createdAt: Date.now(), updatedAt: Date.now(),
};
const saved = { ...row, id: "saved", cwd: "/work/saved" };
const chat: Session = { ...row, modelSettings: {}, blocks: [{ id: "m", role: "user", text: "Hi" }] };
const recents = [row, saved].map(({ cwd }) => ({ path: cwd, openedAt: Date.now() }));
const loaded = new Set([row.cwd]);
let store: SessionStateStore;
let root: Root;
let container: HTMLDivElement;
let history: SessionSummary[];
let machines: RemoteMachine[];
let publications: { nodeId: string; sessions: HubEntry[]; looks: { cwd: string; name?: string }[]; seen?: string[] }[];
let failNextPublish: boolean;
let seesClients: boolean;
let aliases: Set<string>;
let deliver: (result: { commands: WindowCommand[]; images?: { sessionId: string; id: string }[] }) => void;
const dispatchQueue = vi.fn(() => ({ accepted: true }));
const runtimeRemoved = vi.fn();
const remove = vi.fn((path: string, _options: { purgeData: false }) => archiveProject(path));
const archive = (path: string) => archiveFromPhone(path, store.snapshot(), remove);
const updateSession = vi.fn(async () => ({ accepted: true }));
const removed = new Set<string>();
const runSourceRemoved = (id: string) => removed.has(id);
function Workspace({ reported }: { reported?: Session[] }) {
  usePhoneHub(store, history, recents, loaded, true, dispatchQueue, archive, updateSession, runtimeRemoved, reported, runSourceRemoved);
  return createElement(PhoneHubSettings, { machines, loaded: true });
}
const render = () => act(async () => root.render(createElement(Workspace)));
const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
const click = async () => {
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label^="Phone hub:"]');
  if (trigger && !trigger.getAttribute("aria-label")?.includes("Vivobook")) {
    await act(async () => trigger.click());
    const option = [...document.querySelectorAll('[role="option"]')].find(item =>
      item.textContent?.includes("Vivobook")) as HTMLButtonElement | undefined;
    if (!option) throw new Error("missing Vivobook in the phone hub menu");
    await act(async () => option.click());
  }
  await act(async () => toggle().click());
};
beforeEach(() => {
  removed.clear();
  dispatchQueue.mockClear();
  runtimeRemoved.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  localStorage.clear();
  machines = [local, hub];
  history = [row];
  publications = [];
  failNextPublish = false;
  seesClients = false;
  aliases = new Set(["/alias"]);
  store = new SessionStateStore([chat]);
  vi.mocked(invoke).mockImplementation(async (cmd, input) => {
    if (cmd === "remote_machines") return machines;
    if (cmd === "home_dir") return "/Users/me";
    if (cmd === "write_attachment") return "/pasted";
    if (cmd === "inspect_paths") return [{ size: 3, isDir: false }];
    if (cmd === "read_file_base64") return "YWJj";
    if (cmd === "sync_project_origins") return ["Laptop", {}, {}];
    if (cmd === "operator_path_canonical") {
      const { path } = input as { path: string };
      const resolved = path.replace(/\/\.$/, "");
      if (resolved === "/broken") return path; // Native fallback on canonicalize error.
      if (resolved === "/unreadable") throw new Error("permission denied");
      return aliases.has(resolved) ? "/Users/me/Documents/projects/upwork/client" : resolved;
    }
    if (cmd !== "remote_request") throw new Error(cmd);
    const { machineId, method, params } = input as { machineId: string; method: string; params: typeof publications[number] };
    if (machineId !== hub.id && machineId !== local.id) throw new Error("Unexpected machine");
    if (method === "node.publish") {
      publications.push(params);
      if (failNextPublish) {
        failNextPublish = false;
        throw new Error("Hub unavailable");
      }
      return { need: [], clients: seesClients };
    }
    if (method === "node.commands") return new Promise(resolve => { deliver = resolve; });
    if (method === "node.ack") return { ok: true };
    if (method === "node.attachment") return { size: 3, offset: 3, data: "YWJj" };
    if (method === "attachments.upload") return { offset: 3 };
    throw new Error(method);
  });
  vi.mocked(listSessionsByProject).mockResolvedValue([saved]);
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...saved });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll("[data-dialog-popover]").forEach(node => node.parentElement?.remove());
  resetRuntimes();
  resetChatOwnership();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("delivers a hidden window's approval without waiting for any polling timer", async () => {
  Object.defineProperty(document, "hidden", { value: true, configurable: true });
  const allow = vi.fn();
  let turn!: TurnSink;
  const hooks: AppTurnHooks = {
    startTurn: (_, __, sink) => new Promise(() => { turn = sink; }),
    cancelTurn: async () => undefined, killTurn: async () => undefined,
    steerTurn: async () => undefined, respondApproval: allow,
    respondQuestion: () => undefined, changed: () => undefined,
  };
  const runtime = ensureRuntime(chat, () => hooks);
  runtime.dispatch({ type: "send", message: { id: "message", text: "Hi", attachments: [] } });
  turn.accepted();
  await render();
  await click();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
    turn.event({ type: "approval.requested", requestId: 11, title: "Run tests" });
    store.update([{ ...chat, blocks: [
      ...chat.blocks, { role: "approval", text: "Run tests", id: "a", approval: { requestId: 11 } },
    ] }]);
  });
  const ask = publications[1].sessions.find(entry => entry.summary.id === chat.id)!;
  expect(ask.summary).toMatchObject({ needsInput: true, status: "running", runId: "turn-1" });
  expect(ask.content?.session.blocks.at(-1)?.approval?.requestId).toBe(11);
  await act(async () => {
    deliver({ commands: [{
      type: "approve", sessionId: chat.id, requestId: 11, decision: "allow",
      runId: ask.summary.runId!, commandId: "allow",
    }] });
  });
  expect(allow).toHaveBeenCalledExactlyOnceWith(chat.id, 11, "allow");
  expect(invoke).toHaveBeenCalledWith("remote_request", {
    machineId: "hub", method: "node.ack", params: {
      commandId: "allow", nodeId: publications[0].nodeId, receipt: { accepted: true },
    },
  });
  Reflect.deleteProperty(document, "hidden");
});

it("passes a remote photo to the agent once and serves only requested pictures of a shared chat", async () => {
  const file = { id: "photo", name: "test.png", kind: "image" as const, size: 3, mimeType: "image/png" };
  const startTurn = vi.fn<AppTurnHooks["startTurn"]>(() => new Promise(() => {}));
  ensureRuntime(chat, () => ({
    startTurn, cancelTurn: async () => undefined, killTurn: async () => undefined,
    steerTurn: async () => undefined, respondApproval: () => undefined,
    respondQuestion: () => undefined, changed: () => undefined,
  }));
  await render();
  await click();
  const command: HostCommand = { type: "send", sessionId: chat.id, text: "", commandId: "photo-send", attachments: [file] };
  await act(async () => deliver({ commands: [command, command] }));
  expect(startTurn).toHaveBeenCalledExactlyOnceWith(chat.id, expect.objectContaining({
    text: "", attachments: [{ ...file, path: "/pasted" }],
  }), expect.anything());
  expect(loadRuntimeState(chat.id)?.turn?.request.attachments).toEqual([{ ...file, path: "/pasted" }]);
  await act(async () => deliver({ commands: [{ ...command, commandId: "queued" }] }));
  expect(loadRuntimeState(chat.id)?.queue.at(-1)?.attachments).toEqual([{ ...file, path: "/pasted" }]);
  const messageId = loadRuntimeState(chat.id)!.queue.at(-1)!.id;
  const deletion = { type: "removeQueued" as const, commandId: "delete", sessionId: chat.id, messageId };
  await act(async () => deliver({ commands: [deletion, deletion] }));
  expect(loadRuntimeState(chat.id)?.queue).toHaveLength(0);
  expect(runtimeRemoved).toHaveBeenCalledExactlyOnceWith(messageId);
  store.update([{ ...chat, blocks: [{ id: "a", role: "user", text: "", attachments: [{ ...file, data: "YWJj" }] }] }]);
  const images = [{ sessionId: chat.id, id: "photo" }, { sessionId: chat.id, id: "missing" }];
  await act(async () => deliver({ commands: [], images }));
  aliases.add(chat.cwd);
  await act(async () => deliver({ commands: [], images }));
  const uploads = vi.mocked(invoke).mock.calls.filter(([, args]) => (args as { method?: string })?.method === "attachments.upload");
  expect(uploads).toHaveLength(1);
  expect(uploads[0][1]).toMatchObject({ params: { id: "photo", data: "YWJj" } });
});

it("routes sends and queue actions to a Grok window once and rechecks its folder before delivery", async () => {
  const grok: Session = {
    ...chat, harness: "grok", busy: true, queueStatus: "active",
    queuedMessages: [{ id: "q", text: "Later", attachments: [] }],
  };
  store.update([grok]);
  await render();
  await click();
  const now: HostCommand = { type: "sendQueued", commandId: "now", sessionId: chat.id, messageId: "q" };
  const move: HostCommand = { type: "moveQueued", commandId: "move", sessionId: chat.id, messageId: "q" };
  const edit: HostCommand = { ...move, type: "editQueued", commandId: "edit", text: "changed" };
  const remove: HostCommand = { ...move, type: "removeQueued", commandId: "remove" };
  await act(async () => {
    deliver({ commands: [move, now, now, { type: "send", commandId: "new", sessionId: chat.id, text: "Hello" },
      edit, edit, remove, remove] });
  });
  expect(dispatchQueue).toHaveBeenCalledTimes(5);
  expect(dispatchQueue).toHaveBeenNthCalledWith(4, grok, { type: "queue.edit", id: "q", text: "changed" });
  expect(dispatchQueue).toHaveBeenNthCalledWith(5, grok, { type: "queue.remove", id: "q" });
  expect(dispatchQueue).toHaveBeenNthCalledWith(3, grok, expect.objectContaining({ type: "send" }));
  expect(dispatchQueue).toHaveBeenNthCalledWith(1, grok, { type: "queue.move", id: "q", index: "up" });
  expect(dispatchQueue).toHaveBeenNthCalledWith(2, grok, { type: "queue.sendNow", id: "q", wait: true });
  aliases.add(chat.cwd);
  await act(async () => {
    deliver({ commands: [{ ...now, commandId: "private" }, { ...edit, commandId: "private-edit" },
      { ...remove, commandId: "private-remove" }] });
  });
  expect(dispatchQueue).toHaveBeenCalledTimes(5);
});

it("routes Cursor queue and send commands to its session runtime, not the older window queue", async () => {
  const cursor: Session = {
    ...chat, harness: "cursor", busy: true, queueStatus: "active",
    queuedMessages: [{ id: "q", text: "Later", attachments: [] }],
  };
  store.update([cursor]);
  const startTurn = vi.fn<AppTurnHooks["startTurn"]>(() => new Promise(() => {}));
  const runtime = ensureRuntime(cursor, () => ({
    startTurn, cancelTurn: async () => undefined, killTurn: async () => undefined,
    steerTurn: async () => undefined, respondApproval: () => undefined,
    respondQuestion: () => undefined, changed: () => undefined,
  }));
  await render();
  await click();
  const now: HostCommand = { type: "sendQueued", commandId: "now", sessionId: cursor.id, messageId: "q" };
  const move: HostCommand = { type: "moveQueued", commandId: "move", sessionId: cursor.id, messageId: "q" };
  const send: HostCommand = { type: "send", commandId: "new", sessionId: cursor.id, text: "Hello" };
  await act(async () => {
    deliver({ commands: [move, now, now, send] });
  });
  expect(dispatchQueue).not.toHaveBeenCalled();
  expect(startTurn).toHaveBeenCalledExactlyOnceWith(cursor.id, expect.objectContaining({ id: "q" }), expect.anything());
  expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["phone-new"]);
});

it("sends to an idle Cursor chat whose runtime has not started yet through the window", async () => {
  // A chat nothing was sent to since the app opened has no runtime. The
  // window's own send creates it; the phone must not be told to go to the Mac.
  const cursor: Session = { ...chat, harness: "cursor" };
  store.update([cursor]);
  await render();
  await click();
  const send: HostCommand = { type: "send", commandId: "new", sessionId: cursor.id, text: "Hello" };
  await act(async () => {
    deliver({ commands: [send] });
  });
  expect(dispatchQueue).toHaveBeenCalledExactlyOnceWith(cursor, expect.objectContaining({ type: "send" }));
});

it("withdraws a watched chat when its owner moves to a private worktree during another transcript load", async () => {
  const action = await watchChat(chat.id, chat);
  const pending = Promise.withResolvers<Session>();
  vi.mocked(peekSession).mockReturnValue(pending.promise);
  await render();
  await click();
  expect(peekSession).toHaveBeenCalledWith(saved.id);
  await act(async () => {
    action.publish({ ...chat, worktreeCwd: "/alias" });
    pending.resolve({ ...chat, ...saved });
  });
  expect(publications[0].sessions.map(entry => entry.summary.id)).toEqual([saved.id]);
});

it("publishes the owner's queue and follows updates without a change to the shell", async () => {
  const owner = { ...chat, busy: true, queuedMessages: [{ id: "q", text: "waiting", attachments: [] }] };
  const action = await watchChat(chat.id, owner);
  await render();
  await click();
  const latest = () => publications.at(-1)?.sessions.find(entry => entry.summary.id === chat.id);
  expect(latest()?.content?.session.queuedMessages).toEqual(owner.queuedMessages);
  expect(latest()?.summary.status).toBe("running");
  await act(async () => {
    action.publish({ ...chat, title: "Finished" });
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(latest()?.summary).toMatchObject({ title: "Finished", status: "idle" });
  expect(latest()?.content?.session.queuedMessages).toBeUndefined();
});

it("never dispatches watched phone commands to a leftover runtime or guesses a turn id", async () => {
  const startTurn = vi.fn<AppTurnHooks["startTurn"]>(() => new Promise(() => {}));
  ensureRuntime(chat, () => ({
    startTurn, cancelTurn: async () => undefined, killTurn: vi.fn(), steerTurn: vi.fn(),
    respondApproval: vi.fn(), respondQuestion: vi.fn(), changed: vi.fn(),
  }));
  await watchChat(chat.id, { ...chat, busy: true });
  await render();
  await click();
  await act(async () => deliver({ commands: [
    { type: "send", commandId: "send", sessionId: chat.id, text: "Hello" },
    { type: "cancel", commandId: "stop", sessionId: chat.id, runId: "turn-1" },
    { type: "approve", commandId: "approve", sessionId: chat.id, runId: "turn-1", requestId: 7, decision: "allow" },
    { type: "answer", commandId: "answer", sessionId: chat.id, runId: "turn-1", requestId: 7, reply: { kind: "skipped" } },
    { type: "updateSession", commandId: "rename", sessionId: chat.id, patch: { title: "next" }, expiresAfterPollMs: 15_000 },
    { type: "updateSession", commandId: "archive", sessionId: chat.id, patch: { archived: true }, expiresAfterPollMs: 15_000 },
  ] }));
  expect(startTurn).not.toHaveBeenCalled();
  expect(dispatchQueue).toHaveBeenCalledExactlyOnceWith(chat, expect.objectContaining({ type: "send" }), { cwd: chat.cwd }, expect.any(AbortSignal));
  expect(updateSession).not.toHaveBeenCalled();
  for (const commandId of ["stop", "approve", "answer", "rename", "archive"]) {
    expect(invoke).toHaveBeenCalledWith("remote_request", expect.objectContaining({
      method: "node.ack", params: expect.objectContaining({
        commandId, receipt: { accepted: false, error: RUNS_IN_ANOTHER_WINDOW },
      }),
    }));
  }
});

it("reserves a watched move as unconfirmed until its owner replies", async () => {
  await watchChat(chat.id, chat);
  await render();
  await click();
  const read = () => JSON.parse(localStorage.getItem("monocode.phoneHub.receipts.v1") ?? "[]") as { receipt: { accepted: boolean } }[];
  const initial = vi.fn();
  dispatchQueue.mockImplementationOnce(() => {
    initial(read().at(-1)?.receipt.accepted);
    return { accepted: true };
  });
  await act(async () => deliver({ commands: [
    { type: "moveQueued", commandId: "move", sessionId: chat.id, messageId: "q" },
  ] }));
  expect(initial).toHaveBeenCalledWith(false);
  expect(read().at(-1)?.receipt.accepted).toBe(true);
});

it("uses a published owner worktree for queue commands even when the shell has no worktree", async () => {
  const worktreeCwd = "/work/new";
  const action = await watchChat(chat.id, { ...chat, worktreeCwd });
  await render();
  await click();
  const send = { type: "send", commandId: "send", sessionId: chat.id, text: "Hello" } as const;
  await act(async () => deliver({ commands: [send] }));
  expect(dispatchQueue).toHaveBeenCalledExactlyOnceWith(chat, expect.objectContaining({ type: "send" }), { cwd: chat.cwd, worktreeCwd }, expect.any(AbortSignal));
  await act(async () => {
    action.publish({ ...chat, worktreeCwd: "/other" });
    deliver({ commands: [{ ...send, commandId: "again" }] });
  });
  expect(dispatchQueue).toHaveBeenCalledOnce();
});

it("checks the owner's folder before accepting a pin and skips a private copy", async () => {
  const action = await watchChat(chat.id, chat);
  await render();
  await click();
  const pin = { type: "updateSession", sessionId: chat.id, patch: { pinned: true },
    commandId: "pin", expiresAfterPollMs: 15_000 } as const;
  await act(async () => deliver({ commands: [pin] }));
  expect(updateSession).toHaveBeenCalledExactlyOnceWith(chat.id, pin.patch, expect.any(Function));
  await act(async () => {
    action.publish({ ...chat, worktreeCwd: "/alias" });
    deliver({ commands: [{ ...pin, commandId: "again" }] });
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(updateSession).toHaveBeenCalledOnce();
  expect(publications.at(-1)?.sessions.some(entry => entry.summary.id === chat.id)).toBe(false);
});

it("blocks project archive while the owner is busy or has not answered", async () => {
  rememberProject(row.cwd);
  const action = await watchChat(chat.id);
  expect(archive(row.cwd)).toMatchObject({ accepted: false, error: expect.stringContaining("has not answered yet") });
  action.publish({ ...chat, busy: true });
  expect(archive(row.cwd)).toEqual({ accepted: false, error: "A chat is still running in this project" });
  action.publish({ ...chat, cwd: saved.cwd, busy: true });
  expect(archive(saved.cwd)).toEqual({ accepted: false, error: "A chat is still running in this project" });
  expect(remove).not.toHaveBeenCalled();
});

it("archives a published project through the rail once, keeps history off the wire and allows restore", async () => {
  rememberProject(row.cwd);
  await render();
  await click();
  const command = { type: "archiveProject", commandId: "archive", projectId: encodeURIComponent(row.cwd),
    expiresAfterPollMs: 15_000 } as const;
  await act(async () => {
    deliver({ commands: [command, command] });
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(remove).toHaveBeenCalledExactlyOnceWith(row.cwd, { purgeData: false });
  expect(loadArchivedProjects()).toMatchObject([{ path: row.cwd }]);
  expect(loadRecents()).toEqual([]);
  expect(history).toEqual([row]);
  expect(publications.at(-1)?.sessions.some(item => item.summary.cwd === row.cwd)).toBe(false);
  expect(publications.at(-1)?.looks.some(item => item.cwd === row.cwd)).toBe(false);
  expect(invoke).toHaveBeenCalledWith("remote_request", {
    machineId: "hub", method: "node.ack", params: {
      nodeId: publications[0].nodeId, commandId: "archive", receipt: { accepted: true },
    },
  });
  await act(async () => {
    rememberProject(row.cwd);
    store.update([chat]);
    await vi.advanceTimersByTimeAsync(16000);
  });
  expect(publications.at(-1)?.sessions.some(item => item.summary.cwd === row.cwd)).toBe(true);
});

it.each(["suspend", "clock rollback"])("refuses an archive that expires during path checks (%s)", async cause => {
  await render();
  await click();
  await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
  vi.mocked(invoke).mockImplementationOnce(async () => {
    if (cause === "suspend") {
      vi.setSystemTime(Date.now() + 1);
    } else {
      vi.setSystemTime(Date.now() - 60_000);
      vi.advanceTimersByTime(1);
    }
    return row.cwd;
  });
  await act(async () => {
    deliver({ commands: [{ type: "archiveProject", commandId: "late", projectId: encodeURIComponent(row.cwd),
      expiresAfterPollMs: 15_000 }] });
  });
  expect(remove).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("remote_request", {
    machineId: "hub", method: "node.ack", params: {
      nodeId: publications[0].nodeId, commandId: "late", receipt: { accepted: false, error: "Archive request expired" },
    },
  });
});

it("keeps a chat edit valid across a heartbeat during its path check", async () => {
  await render();
  await click();
  let finish!: () => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(row.cwd);
  }));
  await act(async () => {
    deliver({ commands: [{ type: "updateSession", sessionId: row.id, patch: { pinned: true },
      commandId: "pin", expiresAfterPollMs: 30_000 }] });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(publications.length).toBeGreaterThan(1);
    finish();
  });
  expect(updateSession).toHaveBeenCalledExactlyOnceWith(row.id, { pinned: true }, expect.any(Function));
});

it("rechecks paths on a chat edit and refreshes an unvisited project's saved rows", async () => {
  await render();
  await click();
  aliases.add(row.cwd);
  vi.mocked(listSessionsByProject).mockResolvedValue([{ ...saved, archived: true }]);
  await act(async () => {
    deliver({ commands: [row.id, saved.id].map(sessionId => ({
      type: "updateSession", sessionId, patch: { archived: true }, commandId: sessionId, expiresAfterPollMs: 15_000,
    })) });
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(updateSession).toHaveBeenCalledExactlyOnceWith(saved.id, { archived: true }, expect.any(Function));
  expect(publications.at(-1)?.sessions).toEqual([]);
});

it("does not archive while a stopped chat's process may still be working", () => {
  const session = { ...row, blocks: [], modelSettings: {}, runtimeBusy: true } as unknown as Parameters<typeof archiveFromPhone>[1][number];
  expect(archiveFromPhone(row.cwd, [session], remove)).toMatchObject({ accepted: false });
  expect(remove).not.toHaveBeenCalled();
});

it("archives a rail-only pin but refuses unpublished paths, changed aliases and a chat that started since publish", async () => {
  savePinnedProjects(["/pin"]);
  await render();
  await click();
  aliases.add(saved.cwd);
  store.update([{ ...chat, busy: true }]);
  await act(async () => {
    deliver({ commands: ["/not-published", saved.cwd, row.cwd, "/pin"].map((cwd, i) =>
      ({ type: "archiveProject", commandId: String(i), projectId: encodeURIComponent(cwd), expiresAfterPollMs: 15_000 })) });
  });
  expect(remove).toHaveBeenCalledExactlyOnceWith("/pin", { purgeData: false });
  expect(invoke).toHaveBeenCalledWith("remote_request", {
    machineId: "hub", method: "node.ack", params: {
      nodeId: publications[0].nodeId, commandId: "2",
      receipt: { accepted: false, error: "A chat is still running in this project" },
    },
  });
});

it("does no hub work until this Mac is switched on", async () => {
  machines = [local];
  await render();
  expect(toggle().disabled).toBe(false);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("This Mac");
  expect(container.textContent).toContain(
    "Your phone sees recent chats from this window while Clupiler is open.",
  );
  expect(invoke).not.toHaveBeenCalled();
});

it("publishes stored and live chats, observes text-only changes and persists the opt-in and UUID", async () => {
  await render();
  await click();
  expect(publications).toHaveLength(1);
  const first = publications[0];
  expect(first.nodeId).toMatch(/^[a-f0-9-]{36}$/);
  expect(first.sessions.map(entry => entry.summary.id).sort()).toEqual(["live", "saved"]);
  expect(container.textContent).toMatch(/Last sent .* · 2 chats/);
  await act(async () => {
    store.update([{ ...chat, blocks: [...chat.blocks, { id: "new", role: "assistant", text: "Reply" }] }], true);
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(publications[1].sessions.find(entry => entry.summary.id === "live")?.content?.session.blocks).toHaveLength(2);
  expect(peekSession).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(publications[2].nodeId).toBe(first.nodeId);
  await click();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  // Switching off sends one last, empty list. Closing the window did not.
  expect(publications).toHaveLength(4);
  expect(publications[3]).toMatchObject({ nodeId: first.nodeId, projects: [], sessions: [] });
});

it("keeps the final idle blocks when a model report arrives before the pane's last write", async () => {
  store.update([{ ...chat, busy: true }]);
  await render();
  await click();
  const updated = { ...chat, blocks: [...chat.blocks, { id: "new", role: "assistant" as const, text: "Done" }] };
  vi.mocked(listSessionsByProject).mockResolvedValue([row]);
  vi.mocked(peekSession).mockResolvedValue(chat);
  vi.mocked(flushSessionWrites).mockImplementationOnce(async id => {
    expect(id).toBe(chat.id);
    vi.mocked(peekSession).mockResolvedValue(updated);
  });
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 };
  store.update([]);
  for (const reported of [[{ ...chat, blocks: [], modelRuns: [run] }], []]) {
    await act(async () => root.render(createElement(Workspace, { reported })));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    const latest = publications.at(-1)!.sessions.find(entry => entry.summary.id === chat.id)!;
    expect(latest.summary.status).toBe("idle");
    expect(latest.summary.background ?? 0).toBe(reported.length);
    expect(latest.content!.session.blocks).toEqual(updated.blocks);
    expect(latest.content!.session.running?.length ?? 0).toBe(reported.length);
  }
});

it("updates an attached chat's jobs and reports without changing its place", async () => {
  await render();
  await click();
  const latest = () => publications.at(-1)!.sessions.find(entry => entry.summary.id === chat.id)!;
  const { updatedAt } = latest().summary;
  const jobs = [{ id: "shell", kind: "shell" as const, startedAt: 1, description: "Build" }];
  const modelRuns = [{ id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 }];
  for (const next of [{ ...chat, jobs, modelRuns }, { ...chat, jobs }, chat]) {
    await act(async () => {
      store.update([next]);
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(latest().summary).toMatchObject({ status: "idle", updatedAt });
    expect(latest().summary.background ?? 0).toBe((next.jobs?.length ?? 0) + (next.modelRuns?.length ?? 0));
  }
});

it("keeps a newly archived detached chat out of stale sidebar history", async () => {
  store.update([]);
  vi.mocked(listSessionsByProject).mockImplementation(async cwd => cwd === row.cwd ? [{ ...row, archived: true }] : [saved]);
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 };
  await act(async () => root.render(createElement(Workspace, { reported: [{ ...chat, modelRuns: [run] }] })));
  await click();
  expect(publications[0].sessions.map(entry => entry.summary.id)).toEqual([saved.id]);
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(publications.at(-1)!.sessions.map(entry => entry.summary.id)).toEqual([saved.id]);
});

it("checks a private sidebar worktree even when the detached report and disk are public", async () => {
  store.update([]);
  history = [{ ...row, worktreeCwd: "/alias" }];
  vi.mocked(listSessionsByProject).mockImplementation(async cwd => cwd === row.cwd ? [row] : [saved]);
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 };
  await act(async () => root.render(createElement(Workspace, { reported: [{ ...chat, modelRuns: [run] }] })));
  await click();
  expect(publications[0].sessions.map(entry => entry.summary.id)).toEqual([saved.id]);
});

it.each(["archive", "purge", "external archive"])("omits a detached transcript during a pending %s before sending it", async action => {
  store.update([]);
  vi.mocked(listSessionsByProject).mockImplementation(async cwd => cwd === row.cwd ? [row] : [saved]);
  const pending = Promise.withResolvers<Session>();
  vi.mocked(peekSession).mockImplementation(async id => id === row.id ? pending.promise : { ...chat, ...saved });
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 };
  await act(async () => root.render(createElement(Workspace, { reported: [{ ...chat, modelRuns: [run] }] })));
  await click();
  expect(peekSession).toHaveBeenCalledWith(row.id);
  if (action === "purge") removed.add(row.id);
  else if (action === "external archive") {
    vi.mocked(listSessionsByProject).mockResolvedValue([{ ...row, archived: true }]);
  } else history = [{ ...row, archived: true }];
  await render();
  await act(async () => pending.resolve(chat));
  expect(publications[0].sessions.map(entry => entry.summary.id)).toEqual([saved.id]);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(publications.at(-1)!.sessions.map(entry => entry.summary.id)).toEqual([saved.id]);
});

it("checks a detached report's worktree even when history and disk still say it is public", async () => {
  const runs = new WindowModelRuns();
  runs.remember({ ...chat, ...saved, worktreeCwd: "/alias", modelRuns: [
    { id: "r", route: "codex", task: "ask", startedAt: 1, expiresAt: Date.now() + 60_000 },
  ] });
  await act(async () => root.render(createElement(Workspace, { reported: [...runs.values()] })));
  await click();
  expect(publications[0].sessions.map(entry => entry.summary.id)).toEqual([chat.id]);
});

it("holds a chat back while only its report names a private worktree, even when one phone may see those", async () => {
  seesClients = true;
  configurePhoneHub(local.id, true);
  store.update([]);
  const client = { ...row, id: "client", cwd: "/alias" };
  history = [row, client];
  vi.mocked(peekSession).mockImplementation(async id => ({ ...chat, ...(id === "client" ? client : saved) }));
  const report = { ...chat, ...saved, worktreeCwd: "/alias", modelRuns: [
    { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 600_000 },
  ] };
  await act(async () => root.render(createElement(Workspace, { reported: [report] })));
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  const ids = publications.at(-1)!.sessions.map(entry => entry.summary.id);
  expect(ids).toContain("client");
  expect(ids).not.toContain(saved.id);
  vi.mocked(listSessionsByProject).mockResolvedValue([{ ...saved, worktreeCwd: "/alias" }]);
  vi.mocked(peekSession).mockImplementation(async id =>
    ({ ...chat, ...(id === "client" ? client : { ...saved, worktreeCwd: "/alias" }) }));
  await act(async () => vi.advanceTimersByTimeAsync(40_000));
  const entry = publications.at(-1)!.sessions.find(item => item.summary.id === saved.id);
  expect(entry?.summary.worktreeCwd).toBe("/alias");
});

it("holds a chat back while only the sidebar names its private worktree, even when one phone may see those", async () => {
  seesClients = true;
  configurePhoneHub(local.id, true);
  store.update([]);
  const client = { ...row, id: "client", cwd: "/alias" };
  history = [{ ...row, worktreeCwd: "/alias" }, client];
  vi.mocked(listSessionsByProject).mockImplementation(async cwd => cwd === row.cwd ? [row] : [saved]);
  vi.mocked(peekSession).mockImplementation(async id =>
    ({ ...chat, ...(id === "client" ? client : id === row.id ? row : saved) }));
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 600_000 };
  await act(async () => root.render(createElement(Workspace, { reported: [{ ...chat, modelRuns: [run] }] })));
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  const ids = publications.at(-1)!.sessions.map(entry => entry.summary.id);
  expect(ids).toContain("client");
  expect(ids).not.toContain(row.id);
});

it.each(["sidebar", "report"])("holds an open chat back while only its %s names a private worktree, even when one phone may see those", async source => {
  seesClients = true;
  configurePhoneHub(local.id, true);
  const client = { ...row, id: "client", cwd: "/alias" };
  history = [source === "sidebar" ? { ...row, worktreeCwd: "/alias" } : row, client];
  vi.mocked(peekSession).mockImplementation(async id => ({ ...chat, ...(id === "client" ? client : saved) }));
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 600_000 };
  const reported = source === "report" ? [{ ...chat, worktreeCwd: "/alias", modelRuns: [run] }] : [];
  await act(async () => root.render(createElement(Workspace, { reported })));
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  const ids = publications.at(-1)!.sessions.map(entry => entry.summary.id);
  expect(ids).toContain("client");
  expect(ids).not.toContain(row.id);
});

it("holds a chat back when its report's worktree turns private while the transcript loads", async () => {
  seesClients = true;
  configurePhoneHub(local.id, true);
  store.update([]);
  const client = { ...row, id: "client", cwd: "/alias" };
  history = [client];
  vi.mocked(listSessionsByProject).mockResolvedValue([]);
  vi.mocked(peekSession).mockImplementation(async id => {
    if (id === saved.id) aliases.add("/tree");
    return { ...chat, ...(id === "client" ? client : saved) };
  });
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 600_000 };
  const reported = [{ ...chat, ...saved, worktreeCwd: "/tree", modelRuns: [run] }];
  await render();
  // The hub has said by now that one phone may see private projects.
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(publications.at(-1)!.sessions.map(entry => entry.summary.id)).toEqual(["client"]);
  vi.mocked(listSessionsByProject).mockResolvedValue([saved]);
  await act(async () => root.render(createElement(Workspace, { reported })));
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(peekSession).toHaveBeenCalledWith(saved.id);
  expect(publications.flatMap(item => item.sessions).map(entry => entry.summary.id)).not.toContain(saved.id);
});

it("rechecks the saved worktree when a detached report arrives", async () => {
  await render();
  await click();
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...saved, worktreeCwd: "/alias" });
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 };
  const reported = [{ ...chat, ...saved, blocks: [], modelRuns: [run] }];
  await act(async () => root.render(createElement(Workspace, { reported })));
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(publications.at(-1)!.sessions.map(entry => entry.summary.id)).toEqual([chat.id]);
});

it.each([row.cwd, saved.cwd, "/off-rail"])("rechecks recovered work in %s until archive or deletion", async cwd => {
  const other = { ...row, cwd, id: "other" };
  vi.mocked(listSessionsByProject).mockImplementation(async path => path === cwd ? [other] : []);
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...other });
  const run = { id: "r", route: "codex", task: "ask" as const, startedAt: 1, expiresAt: Date.now() + 60_000 };
  const reported = [{ ...chat, ...other, cwd: cwd + "/", blocks: [], modelRuns: [run] }];
  await act(async () => root.render(createElement(Workspace, { reported })));
  await click();
  const latest = () => publications.at(-1)!.sessions.find(entry => entry.summary.id === other.id);
  expect(latest()?.content?.session.running).toHaveLength(1);
  vi.mocked(listSessionsByProject).mockRejectedValueOnce(new Error("Try again"));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(publications.at(-1)!.sessions.map(entry => entry.summary.id)).toEqual([chat.id]);
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(latest()!.content!.session.running).toBeUndefined();
  vi.mocked(listSessionsByProject).mockResolvedValue(cwd === saved.cwd ? [{ ...other, archived: true }] : []);
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(latest()).toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(latest()).toBeUndefined();
});

it("publishes detached runs without replacing the transcript or reviving saved jobs", async () => {
  let windowRuns!: WindowModelRuns;
  function DetachedWorkspace() {
    const [reported, setReported] = useState<Session[]>([]);
    const [runs] = useState(() => new WindowModelRuns(setReported));
    windowRuns = runs;
    useModelRunExpiry(reported, id => runs.prune(id, Date.now()));
    return createElement(Workspace, { reported });
  }
  const stored = { ...chat, ...saved, jobs: [{ id: "stale", description: "Old", kind: "shell" as const, startedAt: 1 }] };
  vi.mocked(listSessionsByProject).mockResolvedValueOnce([]);
  vi.mocked(peekSession).mockResolvedValue(stored);
  await act(async () => root.render(createElement(DetachedWorkspace)));
  await click();
  const latest = () => publications.at(-1)!.sessions.find(entry => entry.summary.id === saved.id)!;
  expect(latest()).toBeUndefined();
  const run = { id: "r", route: "agy:claude-opus-5-5-high", task: "review" as const,
    startedAt: Date.now(), expiresAt: Date.now() + 20_000 };
  const start = () => act(() => windowRuns.remember({ ...stored, modelRuns: [run] }));
  const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  start();
  await tick(1000);
  expect(latest().content?.session.blocks).toEqual(chat.blocks);
  expect(latest().content?.session.running).toEqual([
    { id: "r", name: "Claude Opus 5.5", kind: "agent", harness: "claude", task: "review", startedAt: run.startedAt },
  ]);
  expect(JSON.stringify(latest())).not.toContain(run.route);
  await tick(15_000);
  expect(latest().content).toBeUndefined();
  expect(latest().summary).toMatchObject({ status: "idle", background: 1 });
  expect(listSessionsByProject).toHaveBeenCalledTimes(5);
  act(() => windowRuns.forget(saved.id));
  await tick(1000);
  expect(latest().content!.session.running).toBeUndefined();
  start();
  await tick(1000);
  expect(latest().content!.session.running).toHaveLength(1);
  await tick(2000);
  expect(windowRuns.get(saved.id)).toBeUndefined();
  expect(latest().content!.session.running).toBeUndefined();
  expect(latest().summary).not.toHaveProperty("background");
});

it("takes its chats off the old hub when another is chosen", async () => {
  await render();
  await click();
  await act(async () => configurePhoneHub("local-engine", false));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(publications).toHaveLength(2);
  expect(publications[1]).toMatchObject({ projects: [], sessions: [] });
});

it("publishes safe recents, pins and chat folders, refreshing on rail, label and logo changes", async () => {
  history.push({ ...row, id: "extra", cwd: "/extra" });
  store.update([chat, { ...chat, id: "extra", cwd: "/extra" }]);
  savePinnedProjects(["/pin", "/alias", "/broken", "remote://other/work", "~/Documents/projects/upwork/client"]);
  await render();
  await click();
  expect(publications[0].looks.map(item => item.cwd).sort()).toEqual(["/extra", "/pin", row.cwd, saved.cwd]);
  expect(publications[0].seen).toBeUndefined();
  for (const change of [
    () => savePinnedProjects(["/new"]),
    () => saveTabGroupLabel("/new", "Personal"),
    notifyTabGroupLogosChanged,
  ]) {
    await act(async () => {
      change();
      await vi.advanceTimersByTimeAsync(1000);
    });
  }
  expect(publications).toHaveLength(4);
  expect(publications[3].looks).toContainEqual(expect.objectContaining({ cwd: "/new", name: "Personal" }));
  expect(publications[3].looks.some(item => item.cwd === "/pin")).toBe(false);
});

it("only sends ids seen on this engine, without the environment prefix", async () => {
  const ids = Array.from({ length: 1001 }, (_, i) => "local:" + i);
  localStorage.setItem("monocode.cli-projects-seen.v1", JSON.stringify(["remote:x", "local2:y", ...ids]));
  configurePhoneHub(local.id, true);
  await render();
  expect(publications[0].seen).toHaveLength(1000);
  expect(publications[0].seen!.every(id => /^\d+$/.test(id))).toBe(true);
});

it("doesn't report a pin beyond the 200 looks as removed", async () => {
  const pins = Array.from({ length: 201 }, (_, i) => "/work/pin" + i);
  savePinnedProjects(pins);
  rememberRemoteProject(local.environmentId, { id: "last", cwd: pins[200], name: "last" });
  localStorage.setItem("monocode.cli-projects-seen.v1", JSON.stringify(["local:last", "local:deleted"]));
  configurePhoneHub(local.id, true);
  await render();
  expect(publications[0].looks).toHaveLength(200);
  expect(publications[0].seen).toEqual(["deleted"]);
});

it("keeps archived and aliased client chats off the wire, including their projects", async () => {
  aliases.add("/Users/me/shortcut");
  history = [
    { ...row, archived: true },
    { ...row, id: "alias", cwd: "/alias" },
    { ...row, id: "relative", worktreeCwd: "~/shortcut" },
  ];
  await render();
  await click();
  // The folder itself is still on the rail, even with its chat archived.
  expect(JSON.stringify(publications.map(({ looks: _, ...rest }) => rest))).not.toMatch(/live|alias/);
  expect(JSON.stringify(publications)).not.toContain("/alias");
  expect(peekSession).toHaveBeenCalledExactlyOnceWith("saved");
});

it("rechecks a live path after a symlink is pointed at a client project", async () => {
  await render();
  await click();
  expect(publications[0].sessions.some(entry => entry.summary.id === "live")).toBe(true);
  aliases.add(row.cwd);
  await act(async () => {
    store.update([{ ...chat, title: "private" }]);
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(JSON.stringify(publications[1])).not.toMatch(/live|private/);
});

it.each(["/broken", "/unreadable"])("isolates canonicalization failures at %s", async path => {
  history.push({ ...row, id: "private", cwd: path }, { ...row, id: "tree", worktreeCwd: path });
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...saved, worktreeCwd: path });
  await render();
  await click();
  expect(publications[0]?.sessions.map(entry => entry.summary.id)).toEqual(["live"]);
});

it("rechecks a live worktree absent from history after the chat unloads", async () => {
  store.update([{ ...chat, worktreeCwd: "/tree" }]);
  await render();
  await click();
  expect(publications[0].sessions.some(entry => entry.summary.id === "live")).toBe(true);
  aliases.add("/tree");
  await act(async () => {
    store.update([]);
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(publications[1].sessions.map(entry => entry.summary.id)).toEqual(["saved"]);
});

it("remembers a newly private live worktree if the removal fails and the chat unloads", async () => {
  await render();
  await click();
  failNextPublish = true;
  await act(async () => {
    store.update([{ ...chat, worktreeCwd: "/alias" }]);
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(publications[1].sessions.map(entry => entry.summary.id)).toEqual(["saved"]);
  await act(async () => {
    store.update([]);
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(publications[2].sessions.map(entry => entry.summary.id)).toEqual(["saved"]);
});

it("revalidates a saved worktree absent from history on a summary-only heartbeat", async () => {
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...saved, worktreeCwd: "/tree" });
  await render();
  await click();
  expect(publications[0].sessions.some(entry => entry.summary.id === "saved")).toBe(true);
  aliases.add("/tree");
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(publications[1].sessions.map(entry => entry.summary.id)).toEqual(["live"]);
});

it("keeps a transcript-only client worktree out of retries until the hub accepts its removal", async () => {
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...saved, worktreeCwd: "/tree" });
  await render();
  await click();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  const first = publications[0].sessions.find(entry => entry.summary.id === saved.id)!;
  expect(first.content?.session.worktreeCwd).toBe("/tree");
  expect(publications[1].sessions.find(entry => entry.summary.id === saved.id)?.contentKey).toBe(first.contentKey);
  expect(peekSession).toHaveBeenCalledTimes(1);

  aliases.add("/tree");
  failNextPublish = true;
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(container.textContent).toContain("Hub unavailable");
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(publications).toHaveLength(4);
  for (const attempt of publications.slice(2)) {
    expect(attempt.sessions.map(entry => entry.summary.id)).toEqual(["live"]);
    const { looks: _, ...publishedChats } = attempt;
    expect(JSON.stringify(publishedChats)).not.toContain(saved.cwd);
    expect(JSON.stringify(attempt)).not.toContain("/tree");
  }
  expect(container.textContent).toContain("1 chat");

  // Once the removal succeeds, a new, safe transcript can replace the old path.
  vi.mocked(peekSession).mockResolvedValue({ ...chat, ...saved, worktreeCwd: "/new" });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(publications[4].sessions.find(entry => entry.summary.id === saved.id)?.content?.session.worktreeCwd)
    .toBe("/new");
});
