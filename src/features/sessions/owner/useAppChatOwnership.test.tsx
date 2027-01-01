// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isQuitSaving } from "../../../app/model/appLifecycle";
import { trackPhoneSend } from "../../mobile/model/phoneRequest";
import { isMonoSession } from "../../monos/model/mono";
import { orchestrator } from "../../orchestration/model/orchestration";
import * as chatState from "../data/chatStateStore";
import { WindowModelRuns } from "../data/sessionCache";
import { flushSessionWrites, replaceInFlightSessions, upsertSession } from "../data/sessionStore";
import { newSession, type Session } from "../model/session";
import { SessionStateStore } from "../model/sessionStateStore";
import { commitRequest } from "../model/rewindBlocked";
import type { Submit } from "../runtime/chatTurns";
import { disposeRuntime, runtimeFor, workingRuntimeIds } from "../runtime/appRuntimes";
import { mobileUsageLimit } from "../model/usageLimit";
import * as ownership from "./chatOwnership";
import { useAppChatOwnership } from "./useAppChatOwnership";
import { useChatOwnership } from "./useChatOwnership";
import { runRelayedAction } from "./viewedChat";

vi.mock("./useChatOwnership", () => ({ useChatOwnership: vi.fn() }));
vi.mock("../../../app/model/appLifecycle", () => ({ isQuitSaving: vi.fn(() => false) }));
vi.mock("../../../integrations/harness", () => ({ bindHarnessSession: vi.fn(), isLiveHarness: vi.fn() }));
vi.mock("../../monos/model/mono", () => ({ isMonoSession: vi.fn(() => false) }));
const { orchestrationRun } = vi.hoisted(() => ({ orchestrationRun: vi.fn() }));
vi.mock("../../orchestration/model/orchestration", () => ({ orchestrator: { letGo: vi.fn(), run: orchestrationRun, switchError: vi.fn() } }));
vi.mock("../../tidy/model/folderCleanup", () => ({ restoreTidyFolder: vi.fn(async () => {}) }));
vi.mock("../runtime/appRuntimes", () => ({
  disposeRuntime: vi.fn(async () => {}),
  runtimeFor: vi.fn(),
  subscribeRuntimeWork: vi.fn(),
  workingRuntimeIds: vi.fn(() => []),
}));
vi.mock("../data/sessionStore", () => ({
  upsertSession: vi.fn(async (chat: Session) => chat),
  flushSessionWrites: vi.fn(async () => {}),
  replaceInFlightSessions: vi.fn(async () => {}),
  peekSession: vi.fn(async () => null),
  shouldPersistSession: (session: Session) => session.blocks.length > 0,
  isPersistableId: (value: string) => /^[A-Za-z0-9_-]+$/.test(value),
}));

let root: Root;

function renderHost(sessions: Session[] = []) {
  const store = new SessionStateStore(sessions);
  const args = {
    sessions,
    sessionState: store,
    sessionsRef: store.ref,
    setSessions: store.setState,
    sessionPaneProps: {
      onStop: vi.fn(), onSaveDraft: vi.fn(() => true), onModelChange: vi.fn(), onEditQueuedMessage: vi.fn(), onDeleteQueuedMessage: vi.fn(),
      onUsageLimitResume: vi.fn(), onUsageLimitResumeAtReset: vi.fn(),
    },
    deliverHandback: vi.fn(),
    queueMonoSessionCompletionRef: { current: vi.fn(async () => {}) },
    windowClosing: { current: false },
    openingSessionIds: { current: new Set<string>() },
    writeHolds: { current: new Map<string, number>() },
    runtimeRestoreChecked: { current: new Set<string>() },
    sawInFlight: { current: false },
    tabsRef: { current: [] },
    inFlightSyncKey: { current: "closed" },
    ensureOpenSessionRef: { current: vi.fn(async () => null) },
    submitUserMessage: vi.fn<Submit>(() => true),
    invalidateLoadedSession: vi.fn(),
    loadStoredSession: vi.fn(async () => null),
    deletedElsewhere: { current: new Set<string>() },
    onRemoveHistorySession: vi.fn(async () => true),
    windowRuns: new WindowModelRuns(),
    adoptedCutOff: { current: new Set<string>() },
    lastPersisted: { current: new Map<string, string>() },
  };
  function Tree() {
    useAppChatOwnership(args);
    return null;
  }
  act(() => root.render(<Tree />));
  const host = vi.mocked(useChatOwnership).mock.lastCall![2];
  return { args, host };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useAppChatOwnership", () => {
  it("records a validated launch once on the owning Mono's original turn", async () => {
    const chat = newSession("codex", "/repo");
    chat.blocks.push({ id: "turn", role: "user", text: "Go" });
    const { args, host } = renderHost([chat]);
    const entry = { sessionId: "child", cwd: "/repo", harness: "codex", model: "default", title: "Work" };
    const link = (turn: unknown, launch: unknown) => runRelayedAction(
      chat.id, { name: "onMonoLaunch", args: [turn, launch] }, true, host.handlers,
    );
    expect(await link("turn", entry)).toBe(false);
    vi.mocked(isMonoSession).mockReturnValue(true);
    expect(await link("gone", entry)).toBe(false);
    expect(await link(42, entry)).toBe(false);
    expect(await link("turn", { ...entry, sessionId: [] })).toBe(false);
    expect(await link("turn", entry)).toBe(true);
    expect(await link("turn", entry)).toBe(true);
    expect(args.sessionsRef.current[0].blocks[0].monoSpawnedSessions).toEqual([entry]);
  });

  it("validates artifact cards and their turn, saving only the owner's updated transcript", async () => {
    const chat = newSession("codex", "/repo");
    chat.blocks.push({ id: "one", role: "user", text: "Go" }, { id: "two", role: "user", text: "Again" });
    const { args, host } = renderHost([chat]);
    const card = { id: "a", title: "Report", kind: "html", summary: "Results" };
    const post = (...sent: unknown[]) => runRelayedAction(
      chat.id, { name: "onArtifactCard", args: sent }, true, host.handlers,
    );
    for (const bad of [null, {}, { ...card, id: 1 }, { ...card, title: false },
      { ...card, kind: "other" }, { ...card, summary: [] }]) {
      expect(await post(bad, "one")).toBe(false);
    }
    expect(await post(card, 1)).toBe(false);
    expect(await post(card, "gone")).toBe(false);
    expect(upsertSession).not.toHaveBeenCalled();
    expect(await post(card, "one")).toBe(true);
    expect(await post({ ...card, id: "b" }, null)).toBe(true);
    const updated = args.sessionsRef.current[0];
    expect(updated.blocks[0].artifactCards).toEqual([card]);
    expect(updated.blocks[1].artifactCards).toEqual([{ ...card, id: "b" }]);
    expect(upsertSession).toHaveBeenLastCalledWith(updated);
  });

  it("rechecks a commit request if the owner became busy after publishing the chat", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const ask = (action: unknown) => runRelayedAction(
      chat.id, { name: "onCommitRequest", args: [action] }, true, host.handlers,
    );
    expect(await ask("other")).toBe(false);
    chat.busy = true;
    expect(await ask("merge")).toBe(false);
    chat.busy = false;
    chat.runtimeBusy = true;
    expect(await ask("rewind")).toBe(false);
    expect(args.submitUserMessage).not.toHaveBeenCalled();
    chat.runtimeBusy = false;
    args.submitUserMessage.mockResolvedValueOnce(false);
    expect(await ask("merge")).toBe(false);
    expect(await ask("rewind")).toBe(true);
    expect(args.submitUserMessage).toHaveBeenLastCalledWith(chat.id, commitRequest("rewind"));
  });

  it("blocks CLI sends and drafts when only the owner knows about orchestration", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const checkBoth = async () => {
      const request = "app-cli-new";
      expect(await runRelayedAction(chat.id, {
        name: "onSend", args: ["Go", [], { appRequestId: request }],
      }, true, host.handlers)).toBe(false);
      expect(await runRelayedAction(chat.id, {
        name: "onSaveDraft", args: ["Go", [], request],
      }, true, host.handlers)).toBe(false);
    };
    orchestrationRun.mockReturnValue({ leadId: chat.id });
    await checkBoth();
    orchestrationRun.mockReturnValue(undefined);
    chat.orchestrationLeadId = "lead";
    await checkBoth();
    expect(args.submitUserMessage).not.toHaveBeenCalled();
    expect(args.sessionPaneProps.onSaveDraft).not.toHaveBeenCalled();
  });

  it("rejects a relayed app message before dispatch when the chat has changed projects", async () => {
    const chat = newSession("codex", "/moved");
    const { args, host } = renderHost([chat]);
    const options = { appRequestId: "app-cli-new", appTarget: { cwd: "/repo", supervisedMcp: false } };
    expect(await runRelayedAction(chat.id, {
      name: "onSend", args: ["Go", [], options],
    }, true, host.handlers)).toBe(false);
    expect(await runRelayedAction(chat.id, {
      name: "onSaveDraft", args: ["Go", [], options.appRequestId, "/repo"],
    }, true, host.handlers)).toBe(false);
    expect(args.submitUserMessage).not.toHaveBeenCalled();
    expect(args.sessionPaneProps.onSaveDraft).not.toHaveBeenCalled();
  });

  it("does not save a passed-on draft whose files are not files", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const save = (files: unknown) => runRelayedAction(
      chat.id, { name: "onSaveDraft", args: ["Go", files] }, true, host.handlers,
    );
    expect(await save([null])).toBe(false);
    expect(await save("a.png")).toBe(false);
    expect(args.sessionPaneProps.onSaveDraft).not.toHaveBeenCalled();
    const file = { id: "a1", name: "a.png", mimeType: "image/png", kind: "image", size: 3 };
    expect(await save([file])).toBe(true);
    expect(args.sessionPaneProps.onSaveDraft).toHaveBeenCalledWith(chat.id, "Go", [file]);
  });

  it("does not save a draft for a request the owner already sent or queued", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const save = (requestId: string) => runRelayedAction(
      chat.id, { name: "onSaveDraft", args: ["Go", [], requestId] }, true, host.handlers,
    );
    chat.blocks.push({ id: "u", role: "user", text: "Go", appRequestId: "sent" });
    chat.queuedMessages = [{ id: "queued", text: "Earlier", attachments: [] }];
    expect(await save("sent")).toBe(false);
    expect(await save("queued")).toBe(false);
    expect(args.sessionPaneProps.onSaveDraft).not.toHaveBeenCalled();
    expect(await save("new")).toBe(true);
    expect(args.sessionPaneProps.onSaveDraft).toHaveBeenCalledWith(chat.id, "Go", [], "new");
  });

  it("rechecks CLI request ids and drafts saved since the last published copy", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const send = (appRequestId: string, text: string) => runRelayedAction(
      chat.id, { name: "onSend", args: [text, [], { appRequestId }] }, true, host.handlers,
    );
    chat.blocks.push(
      { id: "u", role: "user", text: "Sent", appRequestId: "app-cli-sent" },
      { id: "d", role: "user", text: "Held", draft: true, appRequestId: "app-cli-held" },
    );
    expect(await send("app-cli-sent", "Sent")).toBe(true);
    expect(await send("app-cli-new", "Go")).toBe(false);
    expect(await send("app-cli-sent", "Different")).toBe(false);
    expect(await send("app-cli-held", "Held")).toBe(false);
    expect(args.submitUserMessage).not.toHaveBeenCalled();
  });

  it("checks a relayed CI repair again and tracks the result in the owner", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const target = { repo: "a/b", number: 1, headOid: "sha", checks: [{ name: "tests", workflow: "CI", url: null }] };
    const request = { text: "Fix CI", prompt: "Fix tests", target };
    const repair = (cwd: unknown, data: unknown) => runRelayedAction(
      chat.id, { name: "onCiRepair", args: [cwd, data] }, true, host.handlers,
    );
    expect(await repair("/other", request)).toBe(false);
    expect(await repair(null, request)).toBe(false);
    expect(await repair(chat.cwd, { ...request, target: { ...target, checks: [1] } })).toBe(false);
    chat.busy = true;
    expect(await repair(chat.cwd, request)).toBe(false);
    expect(args.submitUserMessage).not.toHaveBeenCalled();
    chat.busy = false;
    chat.runtimeBusy = true;
    expect(await repair(chat.cwd, request)).toBe(false);
    chat.runtimeBusy = false;
    chat.queuedMessages = [{ id: "waiting", text: "Being edited", attachments: [] }];
    expect(await repair(chat.cwd, request)).toBe(false);
    expect(args.submitUserMessage).not.toHaveBeenCalled();
    chat.queuedMessages = undefined;
    args.submitUserMessage.mockResolvedValueOnce(false);
    expect(await repair(chat.cwd, request)).toBe(false);
    const { getCiRepairs } = await import("../../inbox/model/ciRepairTracking");
    expect(getCiRepairs().some((entry) => entry.sessionId === chat.id)).toBe(false);
    expect(await repair(chat.cwd, request)).toBe(true);
    expect(args.submitUserMessage).toHaveBeenCalledWith(
      chat.id, request.text, [], expect.objectContaining({ ciRepair: request, onSettled: expect.any(Function) }),
    );
    args.submitUserMessage.mock.lastCall![3]!.onSettled!({ status: "completed", text: "Done" });
    expect(getCiRepairs().find((entry) => entry.sessionId === chat.id)?.phase).toBe("completed");
  });

  it.each(["onUsageLimitResume", "onUsageLimitResumeAtReset"] as const)(
    "rechecks the phone's token at delivery before %s", async (name) => {
      const chat = newSession("codex", "/repo");
      const automatic = name === "onUsageLimitResumeAtReset";
      chat.usageLimit = automatic ? { resetsAt: Date.now() + 60_000 } : {};
      const { args, host } = renderHost([chat]);
      const values = automatic ? [true] : [];
      const action = { name, args: [...values, mobileUsageLimit(chat)!.token] };
      args.sessionState.update([{ ...chat, providerAccountId: "changed" }]);
      await expect(runRelayedAction(chat.id, action, true, host.handlers)).rejects.toThrow("session changed");
      expect(args.sessionPaneProps[name]).not.toHaveBeenCalled();
      args.sessionState.update([chat]);
      await runRelayedAction(chat.id, action, true, host.handlers);
      expect(args.sessionPaneProps[name]).toHaveBeenCalledExactlyOnceWith(chat.id, ...values);
      await runRelayedAction(chat.id, { name, args: values }, true, host.handlers);
      expect(args.sessionPaneProps[name]).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["onEditQueuedMessage", "onDeleteQueuedMessage"] as const)(
    "checks the latest owner edit lock before %s", async (name) => {
      const chat = newSession("codex", "/repo");
      chat.queuedMessages = [{ id: "q", text: "before", attachments: [] }];
      const { args, host } = renderHost([chat]);
      const action = { name, args: name === "onEditQueuedMessage" ? ["q", "new"] : ["q"] };
      args.sessionState.update([{ ...chat, editingQueuedMessageId: "q" }]);
      await expect(runRelayedAction(chat.id, action, true, host.handlers)).rejects.toThrow("being edited");
      args.sessionState.update([{ ...chat, sendingQueuedMessageId: "q" }]);
      await expect(runRelayedAction(chat.id, action, true, host.handlers)).rejects.toThrow("being sent");
      expect(args.sessionPaneProps[name]).not.toHaveBeenCalled();
      args.sessionState.update([chat]);
      await runRelayedAction(chat.id, action, true, host.handlers);
      expect(args.sessionPaneProps[name]).toHaveBeenCalledWith(chat.id, ...action.args);
    },
  );

  it("refuses a passed-on edit that would empty a waiting message", async () => {
    const chat = newSession("codex", "/repo");
    chat.queuedMessages = [{ id: "q", text: "before", attachments: [] }];
    const { args, host } = renderHost([chat]);
    const edit = { name: "onEditQueuedMessage" as const, args: ["q", "  "] };
    await expect(runRelayedAction(chat.id, edit, true, host.handlers)).rejects.toThrow("Invalid prompt");
    expect(args.sessionPaneProps.onEditQueuedMessage).not.toHaveBeenCalled();
  });

  it("does not confirm a model switch while the owner's handoff blocks it", async () => {
    const chat = newSession("codex", "/repo");
    chat.blocks.push({ id: "h", role: "handoff", text: "", handoff: { from: "codex", to: "claude", status: "preparing" } });
    const { args, host } = renderHost([chat]);
    const action = { name: "onModelChange", args: ["claude", "chosen"] };
    await expect(runRelayedAction(chat.id, action, true, host.handlers)).rejects.toThrow("handoff");
    expect(args.sessionPaneProps.onModelChange).not.toHaveBeenCalled();
  });

  it("returns the running window's reason for refusing a model change", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    const action = { name: "onModelChange", args: ["claude", "chosen"] };
    vi.mocked(orchestrator.switchError).mockReturnValueOnce("This chat leads a run.");
    await expect(runRelayedAction(chat.id, action, true, host.handlers)).rejects.toThrow("This chat leads a run.");
    expect(args.sessionPaneProps.onModelChange).not.toHaveBeenCalled();
    await runRelayedAction(chat.id, action, true, host.handlers);
    expect(args.sessionPaneProps.onModelChange).toHaveBeenCalledExactlyOnceWith(chat.id, "claude", "chosen");
  });

  it("flushes a closed chat before saving the remaining running turns and their key", async () => {
    const busy = newSession("cursor", "/repo");
    busy.blocks.push({ id: "u", role: "user", text: "hi" });
    busy.busy = true;
    const { args, host } = renderHost([busy]);
    args.runtimeRestoreChecked.current.add("closed");
    args.sawInFlight.current = true;
    const flush = vi.spyOn(chatState, "flushChatState");
    let saved!: () => void;
    vi.mocked(flushSessionWrites).mockReturnValueOnce(new Promise((done) => { saved = done; }));
    const release = host.released!("closed");
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(orchestrator.letGo).toHaveBeenCalledWith("closed");
    expect(disposeRuntime).toHaveBeenCalledWith("closed", false);
    expect(flushSessionWrites).toHaveBeenCalledWith("closed");
    expect(replaceInFlightSessions).not.toHaveBeenCalled();
    saved();
    await release;
    expect(args.runtimeRestoreChecked.current.has("closed")).toBe(false);
    expect(replaceInFlightSessions).toHaveBeenCalledWith([{ sessionId: busy.id, cwd: busy.cwd }]);
    expect(args.inFlightSyncKey.current).toBe(busy.id);
  });

  it("keeps a reopened runtime and leaves the final list to a quit in progress", async () => {
    const chat = newSession("cursor", "/repo");
    const { args, host } = renderHost([chat]);
    args.sawInFlight.current = true;
    await host.released!(chat.id);
    expect(disposeRuntime).not.toHaveBeenCalled();
    vi.mocked(isQuitSaving).mockReturnValueOnce(true);
    await host.released!("closed");
    expect(disposeRuntime).toHaveBeenCalledWith("closed", false);
    expect(replaceInFlightSessions).not.toHaveBeenCalled();
    expect(args.inFlightSyncKey.current).toBe("closed");
  });

  it("loads only held work and clears the opening mark even when the load fails", async () => {
    const { args, host } = renderHost();
    const changed = vi.spyOn(ownership, "heldChatsChanged");
    vi.mocked(workingRuntimeIds).mockReturnValue(["active"]);
    args.writeHolds.current.set("writing", 1);
    args.openingSessionIds.current.add("opening");
    expect([...host.running!()]).toEqual(["active", "opening", "writing"]);
    await host.load!("opening");
    await host.load!("idle");
    const open = args.ensureOpenSessionRef.current;
    expect(open).not.toHaveBeenCalled();
    open.mockImplementationOnce(async () => {
      args.openingSessionIds.current.add("active");
      throw new Error("read failed");
    });
    await expect(host.load!("active")).rejects.toThrow("read failed");
    expect(open).toHaveBeenCalledWith("active");
    expect(args.openingSessionIds.current.has("active")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("finishes another window's deletion of a previously saved chat during adoption", async () => {
    const chat = newSession("cursor", "/repo");
    chat.blocks.push({ id: "u", role: "user", text: "hi" });
    const { args, host } = renderHost([chat]);
    vi.spyOn(ownership, "adoptsChat").mockReturnValue(true);
    args.onRemoveHistorySession.mockImplementationOnce(async () => {
      expect(args.deletedElsewhere.current.has(chat.id)).toBe(true);
      return true;
    });
    await host.adopt(chat.id);
    expect(args.onRemoveHistorySession).toHaveBeenCalledWith(chat.id, "delete", true, "cli");
    expect(args.deletedElsewhere.current.has(chat.id)).toBe(false);
  });

  it("waits for a starting turn's refusal before answering a watched retry", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    let refuse!: () => void;
    trackPhoneSend(chat.id, "retry", new Promise<boolean>(resolve => { refuse = () => resolve(false); }));
    const action = { name: "onSend", args: ["hi", [], { appRequestId: "retry" }] };
    const result = runRelayedAction(chat.id, action, true, host.handlers);
    refuse();
    await expect(result).resolves.toBe(false);
    expect(args.submitUserMessage).not.toHaveBeenCalled();
  });

  it("acknowledges a retry while a follow-up is waiting or being delivered", async () => {
    const chat = newSession("codex", "/repo");
    const { args, host } = renderHost([chat]);
    vi.mocked(runtimeFor).mockReturnValue({
      snapshot: () => ({
        steeringIds: ["sending"], pendingSteers: [{ id: "waiting" }], queue: [],
        phase: "starting", turn: { request: { id: "starting" } },
      }),
    } as unknown as ReturnType<typeof runtimeFor>);
    for (const appRequestId of ["waiting", "sending", "starting"]) {
      const action = { name: "onSend", args: ["hi", [], { appRequestId, followsUp: true }] };
      await expect(runRelayedAction(chat.id, action, true, host.handlers)).resolves.toBe(true);
    }
    expect(args.submitUserMessage).not.toHaveBeenCalled();
  });

  it("refuses a Send to all another window passed on when this chat should be left out", async () => {
    const busy = { ...newSession("codex", "/repo"), busy: true };
    const drafting = newSession("codex", "/repo");
    drafting.blocks.push({ id: "d", role: "user", text: "half", draft: true });
    const asking = { ...newSession("codex", "/repo"), pendingQuestion: { requestId: 1 } as never };
    const free = newSession("codex", "/repo");
    const { args, host } = renderHost([busy, drafting, asking, free]);
    const send = (host.handlers as unknown as Record<string, (...sent: unknown[]) => Promise<boolean>>).onSend;
    for (const chat of [busy, drafting, asking]) {
      await expect(send(chat.id, "all", [], { appRequestId: "all-b1-" + chat.id })).resolves.toBe(false);
    }
    expect(args.submitUserMessage).not.toHaveBeenCalled();
    args.submitUserMessage.mockReturnValueOnce(true);
    await expect(send(free.id, "all", [], { appRequestId: "all-b1-" + free.id })).resolves.toBe(true);
    expect(args.submitUserMessage).toHaveBeenCalledOnce();
  });

  it("takes a message another window passed on and answers whether it was taken", async () => {
    const chat = newSession("cursor", "/repo");
    chat.blocks.push({ id: "u", role: "user", text: "hi", appRequestId: "old" });
    const { args, host } = renderHost([chat]);
    const send = (host.handlers as unknown as Record<string, (...sent: unknown[]) => Promise<boolean>>).onSend;
    const options = { appRequestId: "r1", followsUp: true };
    args.submitUserMessage.mockReturnValueOnce(Promise.resolve(true) as never);
    await expect(send(chat.id, "hello", [], options)).resolves.toBe(true);
    expect(args.submitUserMessage).toHaveBeenCalledWith(chat.id, "hello", [], options);

    args.submitUserMessage.mockReturnValueOnce(false);
    await expect(send(chat.id, "again", [], null)).resolves.toBe(false);
    args.submitUserMessage.mockReturnValueOnce(Promise.reject(new Error("no project")) as never);
    await expect(send(chat.id, "again", [], null)).resolves.toBe(false);
    expect(args.submitUserMessage).toHaveBeenCalledTimes(3);

    // The chat took this request already: yes, and nothing is sent twice.
    await expect(send(chat.id, "hi", [], { appRequestId: "old" })).resolves.toBe(true);
    // Only this window may rewind its chat or send its own turns' messages.
    await expect(send(chat.id, "edited", [], { resendEdited: true })).resolves.toBe(false);
    await expect(send(chat.id, 7, [], null)).resolves.toBe(false);
    expect(args.submitUserMessage).toHaveBeenCalledTimes(3);
  });
});
