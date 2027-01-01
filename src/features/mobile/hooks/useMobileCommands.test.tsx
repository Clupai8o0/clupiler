// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRemoteSessionActions } from "../../connections/model/remoteSessionActions";
import { createMono, findMono, saveMonoSessionId } from "../../monos/model/mono";
import { orchestrator } from "../../orchestration/model/orchestration";
import { forgetProject, rememberProject } from "../../projects/model/recents";
import * as store from "../../sessions/data/sessionStore";
import { mergeModelSettings, resolveModel } from "../../sessions/model/models";
import { newSession, type Session } from "../../sessions/model/session";
import { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { mobileUsageLimit } from "../../sessions/model/usageLimit";
import { resetChatOwnership, syncOpenChats } from "../../sessions/owner/chatOwnership";
import * as windows from "../../sessions/owner/chatOwnershipTauri";
import { acceptance, elsewhereActions } from "../../sessions/owner/chatWrite";
import { watchChat } from "../../sessions/owner/testing/watchChat";
import * as runtimes from "../../sessions/runtime/appRuntimes";
import type { Submit } from "../../sessions/runtime/chatTurns";
import { useTurnStop } from "../../sessions/runtime/useTurnStop";
import * as files from "../model/mobileAttachments";
import { mobileCatalog, mobileConversation, mobileModels, mobileProjectId } from "../model/mobileWorkspace";
import { trackPhoneSend } from "../model/phoneRequest";
import { useMobileCommands } from "./useMobileCommands";

const cwd = "/project";
const id = "chat";
const params = { sessionId: id, conversationId: id, projectId: mobileProjectId(cwd), text: " hi " };
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(store, "upsertSession").mockResolvedValue(null);
  rememberProject(cwd);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  resetChatOwnership();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderCommands(patch: Partial<Session> = {}) {
  const session = { ...newSession("codex", cwd), id, model: "wanted", ...patch };
  const state = new SessionStateStore([session]);
  const actions = { resume: vi.fn(async () => true), automatic: vi.fn() };
  const args = {
    sessionsRef: state.ref,
    setSessions: state.setState,
    submitUserMessage: vi.fn<Submit>((chatId, text, files = [], options) => {
      const elsewhere = elsewhereActions(chatId);
      return elsewhere ? acceptance(elsewhere.submit(text, files, options)) : true;
    }),
    onRenameHistorySession: vi.fn(async () => true),
    onRemoveHistorySession: vi.fn(async () => true),
    ensureOpenSessionRef: { current: async (): Promise<Session | null> => session },
    openMonoChat: vi.fn(async () => null),
    mobileUsagePending: { current: new Set<string>() },
    mobileUsageActions: { current: actions },
    onModelChange: vi.fn(),
    onModelSettingsChange: vi.fn(),
    onRuntimeModeChange: vi.fn(),
  };
  let command!: ReturnType<typeof useMobileCommands>;
  function Tree() {
    const { onStop } = useTurnStop({
      sessionsRef: state.ref,
      movingChats: { current: new Set() },
      moveHolds: { current: new Set() },
      stoppingToMove: { current: false },
      noteEffortStop: vi.fn(),
      cancelLocalTurn: async () => [],
      onStopRef: { current: null },
    });
    command = useMobileCommands({
      ...args,
      late: () => ({ onStop, onQuestionInteraction: vi.fn(), onQuestionReply: vi.fn() }),
    });
    return null;
  }
  act(() => root.render(<Tree />));
  return { ...args, session, actions, command };
}

describe.each(["conversation.send", "session.start"])("%s", (method) => {
  it("recognizes the device-prefixed command after the owner saves it", async () => {
    const { command, session } = renderCommands();
    const action = await watchChat(id, session);
    const request = "device:request";
    await command(method, params, request);
    const sent = action.mock.calls[0][1] as { args: [string, [], { appRequestId: string }] };
    const { appRequestId } = sent.args[2];
    const blocks = store.sanitizeSessionForPersist({
      ...session, blocks: [{ id: "u", role: "user", text: "hi", appRequestId }],
    }).blocks;
    expect(blocks[0].appRequestId).toBe(appRequestId);
    action.publish({ ...session, blocks });
    await command(method, params, request);
    expect(action).toHaveBeenCalledOnce();
  });

  it("acknowledges requests in the owner's blocks and queue before staging files", async () => {
    const { command, session } = renderCommands();
    const action = await watchChat(id, {
      ...session,
      blocks: [{ id: "u", role: "user", text: "hi", appRequestId: "sent" }],
      queuedMessages: [{ id: "queued", text: "hi", attachments: [] }],
    });
    for (const request of ["sent", "queued"]) {
      await expect(command(method, { ...params, attachments: [{}] }, request)).resolves.toEqual({ sessionId: id });
    }
    expect(action).not.toHaveBeenCalled();
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  it("ignores a stale receipt in the shell and leaves saving to the owner", async () => {
    const { command, session } = renderCommands({
      blocks: [{ id: "old", role: "user", text: "old", appRequestId: "new" }],
    });
    const action = await watchChat(id, { ...session, blocks: [] });
    await command(method, params, "new");
    const options = method === "session.start" ? { appRequestId: "new" } : { appRequestId: "new", followsUp: true };
    expect(action).toHaveBeenCalledExactlyOnceWith(id, { name: "onSend", args: ["hi", [], options] });
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  it("lets the owner check a retry when no copy arrives", async () => {
    vi.useFakeTimers();
    const { command } = renderCommands();
    const action = await watchChat(id);
    const sent = command(method, params, "retry");
    await vi.advanceTimersByTimeAsync(2100);
    await expect(sent).resolves.toEqual({ sessionId: id });
    expect(action).toHaveBeenCalledOnce();
    expect(store.upsertSession).not.toHaveBeenCalled();
  });

  it("reports an owner's refusal even with a pane that accepts immediately", async () => {
    const { command, session } = renderCommands();
    const action = await watchChat(id, session);
    action.mockResolvedValue(false);
    const unregister = registerRemoteSessionActions(id, {
      submit: () => true, saveDraft: vi.fn(), stop: vi.fn(), compact: () => true,
      approve: vi.fn(), answer: vi.fn(), buildPlan: vi.fn(),
    });
    try {
      await expect(command(method, params, "new")).rejects.toThrow(
        method === "session.start" ? "Desktop could not start this session" : "Desktop could not accept the message.",
      );
      expect(store.upsertSession).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("still saves an accepted local message", async () => {
    const { command, session } = renderCommands();
    await command(method, params, "local");
    expect(store.upsertSession).toHaveBeenCalledExactlyOnceWith(session);
  });
});

it.each(["session.start", "conversation.send"])(
  "does not send a %s again when it came in another way while its files were staged", async (method) => {
    const chat = renderCommands();
    vi.spyOn(files, "mobileAttachments").mockImplementation(async () => {
      chat.setSessions((current) => current.map((session) => ({
        ...session, blocks: [{ id: "u", role: "user", text: "hi", appRequestId: "raced" }],
      })));
      return [];
    });
    await expect(chat.command(method, params, "raced")).resolves.toEqual({ sessionId: id });
    expect(chat.submitUserMessage).not.toHaveBeenCalled();
  },
);

it.each(["session.start", "conversation.send"])(
  "waits for a %s that began another way while its files were staged, and tells its refusal", async (method) => {
    const chat = renderCommands();
    let answer!: (taken: boolean) => void;
    vi.spyOn(files, "mobileAttachments").mockImplementation(async () => {
      trackPhoneSend(id, "began", new Promise<boolean>((resolve) => { answer = resolve; }));
      return [];
    });
    const result = chat.command(method, params, "began");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    answer(false);
    await expect(result).rejects.toThrow("Desktop could not");
    expect(chat.submitUserMessage).not.toHaveBeenCalled();
  },
);

it("keeps session.start's local block-only retry check", async () => {
  const chat = renderCommands({ queuedMessages: [{ id: "local", text: "waiting", attachments: [] }] });
  await chat.command("session.start", params, "local");
  expect(chat.submitUserMessage).toHaveBeenCalledOnce();
});

it("acknowledges a relayed follow-up retried directly on the owner while it is in flight", async () => {
  const chat = renderCommands();
  vi.spyOn(runtimes, "runtimeFor").mockReturnValue({
    snapshot: () => ({ steeringIds: ["sending"], pendingSteers: [], queue: [] }),
  } as unknown as ReturnType<typeof runtimes.runtimeFor>);
  await expect(chat.command("conversation.send", params, "sending")).resolves.toEqual({ sessionId: id });
  expect(chat.submitUserMessage).not.toHaveBeenCalled();
});

it.each(["session.start", "conversation.send"])("awaits a pending owner's refusal on a %s retry", async (method) => {
  const chat = renderCommands();
  let refuse!: () => void;
  trackPhoneSend(id, "retry", new Promise<boolean>(resolve => { refuse = () => resolve(false); }));
  const result = chat.command(method, params, "retry");
  await Promise.resolve();
  refuse();
  await expect(result).rejects.toThrow("Desktop could not");
  expect(chat.submitUserMessage).not.toHaveBeenCalled();
});

it("opens an existing chat in another window before checking a session.start retry", async () => {
  const chat = renderCommands();
  chat.sessionsRef.current = [];
  const read = vi.spyOn(store, "getSession").mockResolvedValue(chat.session);
  vi.spyOn(windows, "runsInAnotherWindow").mockResolvedValueOnce(true);
  chat.ensureOpenSessionRef.current = async () => {
    await watchChat(id, {
      ...chat.session, queuedMessages: [{ id: "retry", text: "hi", attachments: [] }],
    });
    chat.sessionsRef.current = [chat.session];
    return chat.session;
  };
  await expect(chat.command("session.start", params, "retry")).resolves.toEqual({ sessionId: id });
  expect(read).not.toHaveBeenCalled();
  expect(chat.submitUserMessage).not.toHaveBeenCalled();
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("does not save a shell after the watched tab closes during a send", async () => {
  const { command, session, sessionsRef } = renderCommands();
  const action = await watchChat(id, session);
  action.mockImplementationOnce(async () => {
    sessionsRef.current = [];
    resetChatOwnership();
    return true;
  });
  await command("conversation.send", params, "new");
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("passes conversation.send to the owner when a new chat has no saved or published copy", async () => {
  vi.useFakeTimers();
  const chat = renderCommands();
  chat.sessionsRef.current = [];
  chat.ensureOpenSessionRef.current = async () => null;
  const action = await watchChat(id);
  await Promise.all([
    expect(chat.command("conversation.send", params, "new")).resolves.toEqual({ sessionId: id }),
    vi.advanceTimersByTimeAsync(2100),
  ]);
  expect(action).toHaveBeenCalledWith(id, { name: "onSend", args: ["hi", [], { appRequestId: "new", followsUp: true }] });
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it.each(["rename", "archive", "delete"])("keeps the sidebar's session.%s checks", async (verb) => {
  const chat = renderCommands();
  const action = await watchChat(id, chat.session);
  await chat.command("session." + verb, { ...params, title: "Title" }, "c");
  if (verb === "rename") {
    expect(chat.onRenameHistorySession).toHaveBeenCalledExactlyOnceWith(id, "Title");
  } else {
    expect(chat.onRemoveHistorySession).toHaveBeenCalledExactlyOnceWith(id, verb, true, "cli");
  }
  expect(action).not.toHaveBeenCalled();
});

it.each(["session.start", "conversation.send"])("keeps the owner route after a failed open for %s", async (method) => {
  const chat = renderCommands();
  chat.sessionsRef.current = [];
  const action = await watchChat(id);
  vi.spyOn(windows, "runsInAnotherWindow").mockResolvedValue(true);
  chat.ensureOpenSessionRef.current = async () => {
    syncOpenChats([]);
    return null;
  };
  await expect(chat.command(method, params, "new")).resolves.toEqual({ sessionId: id });
  expect(action).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ name: "onSend" }));
  expect(chat.submitUserMessage).not.toHaveBeenCalled();
  expect(chat.sessionsRef.current).toEqual([]);
  expect(store.upsertSession).not.toHaveBeenCalled();
});

it("waits for session.cancel to reach the owner without a pane", async () => {
  const { command } = renderCommands();
  const action = await watchChat(id);
  await command("session.cancel", params, "cancel");
  expect(action).toHaveBeenCalledExactlyOnceWith(id, { name: "onStop", args: [] });
});

it("sends to a Mono's unsaved chat without replacing it when its owner has no copy yet", async () => {
  vi.useFakeTimers();
  const mono = createMono();
  saveMonoSessionId(mono.id, id);
  const chat = renderCommands();
  chat.sessionsRef.current = [];
  chat.openMonoChat.mockRejectedValueOnce(new Error("Could not read the chat."));
  chat.ensureOpenSessionRef.current = async () => null;
  const action = await watchChat(id);
  await Promise.all([
    expect(chat.command("conversation.send", { ...params, conversationId: "mono:" + mono.id }, "new"))
      .resolves.toEqual({ sessionId: id }),
    vi.advanceTimersByTimeAsync(2100),
  ]);
  expect(action).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ name: "onSend" }));
  expect(findMono(mono.id)?.sessionId).toBe(id);
  expect(store.upsertSession).not.toHaveBeenCalled();
});

describe("session.configure", () => {
  it("refuses an owner setting after the project leaves the phone catalog", async () => {
    const { command, session } = renderCommands();
    const action = await watchChat(id, session);
    forgetProject(cwd);
    await expect(command("session.configure", { ...params, runtimeMode: "full-access" }, "c"))
      .rejects.toThrow("no longer available");
    await expect(command("session.configure", { ...params, harness: session.harness, model: session.model }, "same"))
      .rejects.toThrow("no longer available");
    expect(action).not.toHaveBeenCalled();
  });

  it("never continues a watched configuration locally after the tab closes", async () => {
    const chat = renderCommands();
    const action = await watchChat(id, chat.session);
    action.mockImplementationOnce(async () => {
      syncOpenChats([]);
      return true;
    });
    await expect(chat.command("session.configure", {
      ...params, harness: "claude", model: "chosen", modelSettings: {}, runtimeMode: "auto",
    }, "c")).rejects.toThrow("session moved");
    expect(chat.onModelSettingsChange).not.toHaveBeenCalled();
    expect(chat.onRuntimeModeChange).not.toHaveBeenCalled();
  });

  it("stops before changing permissions if the owner hides the chat during configuration", async () => {
    const chat = renderCommands();
    const action = await watchChat(id, chat.session);
    action.mockImplementationOnce(async () => {
      action.publish({ ...chat.session, sidebarHidden: true });
      return true;
    });
    await expect(chat.command("session.configure", {
      ...params, harness: "claude", model: "chosen", runtimeMode: "full-access",
    }, "c")).rejects.toThrow("no longer available");
    expect(action).toHaveBeenCalledOnce();
  });

  it("compares against the owner's model and passes the three choices in order", async () => {
    const chat = renderCommands();
    const { harness, model } = chat.session;
    const action = await watchChat(id, { ...chat.session, model: "old" });
    const local = vi.spyOn(orchestrator, "switchError").mockReturnValue("Stale local run");
    const modelSettings = { effort: "high" };
    await chat.command("session.configure", { ...params, harness, model, modelSettings, runtimeMode: "auto" }, "c");
    expect(action.mock.calls).toEqual([
      [id, { name: "onModelChange", args: [harness, model] }],
      [id, { name: "onModelSettingsChange", args: [mergeModelSettings(resolveModel(harness, model), modelSettings)] }],
      [id, { name: "onRuntimeModeChange", args: ["auto"] }],
    ]);
    expect(local).not.toHaveBeenCalled();
    expect(chat.onModelChange).not.toHaveBeenCalled();
    expect(chat.onModelSettingsChange).not.toHaveBeenCalled();
    expect(chat.onRuntimeModeChange).not.toHaveBeenCalled();
  });

  it("skips an unchanged model and stops at the first refusal", async () => {
    const { command, session } = renderCommands();
    const action = await watchChat(id, { ...session, model: "current" });
    action.mockRejectedValueOnce(new Error("This chat is moving."));
    await expect(command("session.configure", {
      ...params, harness: session.harness, model: "current", modelSettings: {}, runtimeMode: "auto",
    }, "c")).rejects.toThrow("This chat is moving.");
    expect(action).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ name: "onModelSettingsChange" }));
  });

  it("keeps the local switch check and local handlers", async () => {
    const chat = renderCommands();
    const choice = { ...params, harness: "claude", model: "chosen", runtimeMode: "auto" };
    vi.spyOn(orchestrator, "switchError").mockReturnValueOnce("Run in progress");
    await expect(chat.command("session.configure", choice, "c")).rejects.toThrow("Run in progress");
    await chat.command("session.configure", choice, "c");
    expect(chat.onModelChange).toHaveBeenCalledExactlyOnceWith(id, "claude", "chosen");
    expect(chat.onRuntimeModeChange).toHaveBeenCalledExactlyOnceWith(id, "auto");
  });

  it("treats a no from the owner as a refused configuration", async () => {
    const { command, session } = renderCommands();
    const action = await watchChat(id, session);
    action.mockResolvedValueOnce(false);
    await expect(command("session.configure", { ...params, runtimeMode: "auto" }, "c")).rejects.toThrow();
  });
});

it.each(["session.configure", "session.resumeUsage", "session.resumeUsageAtReset", "session.answerQuestion", "session.keepQuestionOpen"])(
  "refuses %s when the owner has not sent its copy", async (method) => {
    vi.useFakeTimers();
    const { command } = renderCommands();
    const action = await watchChat(id);
    await Promise.all([
      expect(command(method, { ...params, runtimeMode: "auto", enabled: true }, "c")).rejects.toThrow("has not answered yet"),
      vi.advanceTimersByTimeAsync(2100),
    ]);
    expect(action).not.toHaveBeenCalled();
  },
);

it.each(["session.resumeUsage", "session.resumeUsageAtReset"])("refuses %s after a watched project leaves the catalog", async (method) => {
  const { command, session } = renderCommands();
  const limited = { ...session, usageLimit: method === "session.resumeUsage" ? {} : { resetsAt: Date.now() + 60_000 } };
  const action = await watchChat(id, limited);
  forgetProject(cwd);
  await expect(command(method, { ...params, token: mobileUsageLimit(limited)!.token, enabled: true }, "r"))
    .rejects.toThrow("no longer available");
  expect(action).not.toHaveBeenCalled();
});

it("validates session.resumeUsage against the owner's token and awaits its answer", async () => {
  const { command, session, actions } = renderCommands();
  const limited = { ...session, usageLimit: {} };
  const action = await watchChat(id, limited);
  await expect(command("session.resumeUsage", { ...params, token: "old" }, "r")).rejects.toThrow("session changed");
  expect(action).not.toHaveBeenCalled();
  const request = { ...params, token: mobileUsageLimit(limited)!.token };
  action.mockResolvedValueOnce(false);
  await expect(command("session.resumeUsage", request, "r")).rejects.toThrow("could not continue");
  await command("session.resumeUsage", request, "retry");
  expect(action).toHaveBeenLastCalledWith(id, { name: "onUsageLimitResume", args: [request.token] });
  expect(actions.resume).not.toHaveBeenCalled();
});

it("keeps local automatic usage changes synchronous while the command finishes", async () => {
  const { command, session, actions, mobileUsagePending } = renderCommands({
    usageLimit: { resetsAt: Date.now() + 60_000 },
  });
  const atCall = vi.fn();
  actions.automatic.mockImplementation(() => {
    queueMicrotask(() => atCall(mobileUsagePending.current.size));
  });
  await command("session.resumeUsageAtReset", { ...params, token: mobileUsageLimit(session)!.token, enabled: true }, "a");
  expect(actions.automatic).toHaveBeenCalledExactlyOnceWith(id, true);
  expect(atCall).toHaveBeenCalledWith(0);
});

it("holds session.resumeUsageAtReset until the owner answers and reports its error", async () => {
  const { command, session, actions, mobileUsagePending } = renderCommands();
  const limited = { ...session, usageLimit: { resetsAt: Date.now() + 60_000 } };
  const action = await watchChat(id, limited);
  const request = { ...params, token: mobileUsageLimit(limited)!.token, enabled: false };
  let refuse!: (error: Error) => void;
  action.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  const result = command("session.resumeUsageAtReset", request, "r");
  await Promise.all([
    expect(result).rejects.toThrow("That window is closing."),
    vi.waitFor(() => expect(action).toHaveBeenCalledOnce()).then(() => {
      expect(mobileUsagePending.current.has(id)).toBe(true);
      refuse(new Error("That window is closing."));
    }),
  ]);
  expect(action).toHaveBeenCalledWith(id, { name: "onUsageLimitResumeAtReset", args: [false, request.token] });
  expect(mobileUsagePending.current.size).toBe(0);
  expect(actions.automatic).not.toHaveBeenCalled();
});

it("keeps and answers only the owner's pending question", async () => {
  const { command, session } = renderCommands();
  const action = await watchChat(id, { ...session, pendingQuestion: { requestId: 7, questions: [] } });
  const request = { ...params, requestId: 7, reply: { kind: "skipped" } };
  await command("session.keepQuestionOpen", request, "keep");
  await command("session.answerQuestion", request, "answer");
  expect(action.mock.calls).toEqual([
    [id, { name: "onQuestionInteraction", args: [7] }],
    [id, { name: "onQuestionReply", args: [7, request.reply] }],
  ]);
  action.mockResolvedValueOnce(false);
  await expect(command("session.answerQuestion", request, "late")).rejects.toThrow("already answered");
});

it("offers the owner's model, question and usage token to the phone", async () => {
  const { session } = renderCommands();
  const owner = {
    ...session, runtimeMode: "auto" as const, usageLimit: {}, pendingQuestion: { requestId: 42, questions: [] },
  };
  const action = await watchChat(id, owner);
  vi.spyOn(store, "listSessionsByProject").mockResolvedValue([]);
  expect(await mobileConversation(id, [session])).toMatchObject({
    question: { requestId: 42 }, usageLimit: { token: mobileUsageLimit(owner)!.token },
  });
  expect(await mobileModels(params, [session])).toMatchObject({ current: { runtimeMode: "auto" } });
  action.publish({ ...owner, busy: true });
  expect((await mobileCatalog([session])).sessions).toContainEqual(
    expect.objectContaining({ id, busy: true, waiting: "question" }),
  );
});

it("tells the phone when the window refuses a rename", async () => {
  const chat = renderCommands();
  chat.onRenameHistorySession.mockResolvedValue(false);
  await expect(chat.command("session.rename", { ...params, title: "Title" }, "c"))
    .rejects.toThrow("could not be renamed");
});

it("lists the chats this window only watches, for the phone's routing", async () => {
  const { session } = renderCommands();
  vi.spyOn(store, "listSessionsByProject").mockResolvedValue([]);
  expect((await mobileCatalog([session])).watched).toEqual([]);
  await watchChat(id, { ...session, busy: true });
  expect((await mobileCatalog([session])).watched).toEqual([id]);
});

it("keeps the original Mono launch card when the owner moves outside the phone's projects", async () => {
  const { session } = renderCommands();
  const mono = createMono();
  const thread = newSession("codex", "/home");
  saveMonoSessionId(mono.id, thread.id);
  const launch = { sessionId: id, cwd, title: "Original", harness: session.harness, model: session.model };
  thread.blocks = [
    { id: "u", role: "user", text: "Go", monoSpawnedSessions: [launch] },
    { id: "a", role: "assistant", text: "Started." },
  ];
  await watchChat(id, { ...session, cwd: "/other", title: "Private change", busy: true });
  const shown = await mobileConversation("mono:" + mono.id, [session, thread]);
  expect(shown.turns[0].items.find(item => item.type === "sessions")).toMatchObject({
    sessions: [{ title: "Original", state: "done" }],
  });
});

it("withdraws a saved catalog entry when the owner hides it or leaves the phone's projects", async () => {
  const { session } = renderCommands();
  const action = await watchChat(id, { ...session, sidebarHidden: true });
  vi.spyOn(store, "listSessionsByProject").mockResolvedValue([{ ...session, createdAt: 1, updatedAt: 2 }]);
  expect((await mobileCatalog([session])).sessions).toEqual([]);
  await expect(mobileConversation(id, [session])).rejects.toThrow("no longer available");
  action.publish({ ...session, cwd: "/other" });
  expect((await mobileCatalog([session])).sessions).toEqual([]);
  await expect(mobileConversation(id, [session])).rejects.toThrow("no longer available");
  await expect(mobileModels(params, [session])).rejects.toThrow("no longer available");
});
