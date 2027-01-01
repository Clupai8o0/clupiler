// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { expect, it, vi } from "vitest";
import { formatSessionTitle, newSession, type Session } from "../features/sessions/model/session";
import type { SessionSummary } from "../features/sessions/data/sessionStore";
import { CONTINUE_PROMPT, type ResumedWorkspace } from "../features/sessions/model/inFlight";
import { commitRequest } from "../features/sessions/model/rewindBlocked";
import { resetChatOwnership } from "../features/sessions/owner/chatOwnership";
import { watchChat } from "../features/sessions/owner/testing/watchChat";
import { buildPlanPrompt } from "../features/sessions/model/plan";
import { rewindNote, undoRewindNote } from "../features/sessions/model/turnHistory";
import { rewindTurnId, useSessionTurns } from "../features/sessions/ui/useSessionTurns";
import { lastProjectPath } from "../features/projects/model/recents";
import { createProjectTerminal } from "../features/projects/model/projectTerminal";
import { newEditorWorkspaceTab, newFileTab, newTab, newTerminalFile, newTerminalWorkspaceTab,
  openEditorTab, openTerminalTab } from "../features/workspace/model/layout";
import { LEARN_CHAT_EVENT } from "../features/learning/model/tutor";
import { RUNPOD_CHAT_EVENT, RUNPOD_CHAT_TITLE, setupPrompt } from "../features/runpod/model/setupChat";
import { getHarness } from "../integrations/harness/core/registry";
import { createMono, removeMono, saveMonoSessionId } from "../features/monos/model/mono";
import { clearComposerDraft, getComposerDraft, setComposerDraft } from "../features/sessions/model/draftCache";
import { forceAllFeaturesOn } from "../features/switches/model/featureSwitches";
import { loadInsetLayout, saveInsetLayout } from "../features/settings/model/appearance";

type SidebarProps = ComponentProps<typeof import("./shell/Sidebar").Sidebar>;
type PaneProps = ComponentProps<typeof import("../features/workspace/ui/PaneTree").PaneTree>;
const { sidebar, toasts, pane, runpod, runpodChip } = vi.hoisted(() => ({
  sidebar: vi.fn((_props: SidebarProps) => null),
  pane: vi.fn((_props: PaneProps) => null),
  toasts: vi.fn((_props: { onFocusSession: (id: string) => void }) => null),
  runpod: vi.fn((_props: { active: boolean; projectCwd: string; clientProject: boolean }) => null),
  runpodChip: vi.fn((_props: { variant: string; onOpen?: () => void }) => null),
}));
vi.mock("./shell/Sidebar", () => ({ Sidebar: sidebar }));
vi.mock("../features/sessions/ui/ApprovalToasts", () => ({ ApprovalToasts: toasts }));
vi.mock("../features/workspace/ui/PaneTree", () => ({ PaneTree: pane }));
vi.mock("../features/terminal/ui/ProjectTerminalDock", () => ({ ProjectTerminalDock: () => null }));
vi.mock("../features/settings/ui/SettingsView", () => ({ SettingsView: () => null }));
vi.mock("../features/inbox/ui/InboxView", () => ({ InboxView: () => null }));
vi.mock("../features/search/ui/SearchView", () => ({ SearchView: () => null }));
vi.mock("../features/notes/ui/NotesView", () => ({ NotesView: () => null }));
vi.mock("../features/automations/ui/AutomationsView", () => ({ AutomationsView: () => null }));
vi.mock("../features/learning/ui/LearnView", () => ({ LearnView: () => null }));
vi.mock("../features/runpod/ui/RunpodView", () => ({ RunpodView: runpod }));
vi.mock("../features/runpod/ui/RunpodChip", () => ({ RunpodChip: runpodChip }));
vi.mock("../features/games/ui/GamesView", () => ({ GamesView: () => null }));
vi.mock("@tauri-apps/plugin-dialog", async (importOriginal) => {
  const module = await importOriginal<typeof import("@tauri-apps/plugin-dialog")>();
  return { ...module, message: vi.fn(module.message) };
});

async function withWorkspace(
  sessions: Session[],
  check: () => Promise<void>,
  history: SessionSummary[] = [],
  ipc: Parameters<typeof mockIPC>[0] = () => new Promise(() => {}),
  panes?: Pick<ResumedWorkspace, "tabs" | "projectTerminals">,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockWindows("main");
  mockIPC(ipc, { shouldMockEvents: true });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    const { default: App } = await import("./App");
    const tabs = panes?.tabs ?? sessions.map((session) => newTab(session.id));
    await act(async () => root.render(createElement(App, {
      history,
      resumed: { sessions, tabs, activeTabId: tabs[0].id, projectCwd: sessions[0].cwd, projectTerminals: panes?.projectTerminals },
    })));
    await check();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    // The harness bridge removes its Tauri listeners on the next timer tick.
    await new Promise((resolve) => setTimeout(resolve, 0));
    clearMocks();
    vi.unstubAllGlobals();
  }
}

function sendReport(sessionId: string, action = "start", runId = "r") {
  const id = crypto.randomUUID();
  return emit("monocode-control-request", {
    id, requestId: id, sessionId, namespace: "app", action: "runs.report",
    input: { action, id: runId, ...(action === "start" ? { route: "codex" } : {}) },
  });
}

async function reportRun(sessionId: string, action = "start") {
  await act(async () => sendReport(sessionId, action));
}

it("only acknowledges phone changes after the sidebar saves them", async () => {
  const hub = vi.spyOn(await import("../features/phoneHub/model/usePhoneHub"), "usePhoneHub");
  const session = newSession("codex", "/phone");
  session.blocks.push({ id: "q", role: "user", text: "Hello" });
  const closed = { ...session, id: "closed" };
  const row = { ...session, createdAt: 1, updatedAt: 2, pinned: false };
  let failing = "session_upsert";
  try {
    await withWorkspace([session], async () => {
      const update = hub.mock.lastCall![7]!;
      await act(async () => {
        expect(await update(session.id, { title: "Title" })).toMatchObject({ accepted: false });
        failing = "session_set_pinned";
        expect(await update(session.id, { pinned: true })).toMatchObject({ accepted: false });
        failing = "session_set_archived";
        expect(await update(closed.id, { archived: true })).toMatchObject({ accepted: false });
        failing = "";
        expect(await update(session.id, { title: "Title" })).toEqual({ accepted: true });
        expect(await update(session.id, { pinned: true })).toEqual({ accepted: true });
        expect(await update(closed.id, { archived: true })).toMatchObject({ accepted: false });
      });
      expect(row.title).toBe(formatSessionTitle(session.harness, "Title"));
      expect(row.pinned).toBe(true);
    }, [], (cmd, args) => {
      if (cmd === failing) throw new Error("Disk full");
      if (cmd === "session_get") return closed;
      if (cmd === "session_upsert") {
        row.title = (args as { session: Session }).session.title;
        return { ...row };
      }
      if (cmd === "session_list_by_project") return [row];
      if (cmd === "session_set_pinned") row.pinned = true;
      if (cmd === "session_set_pinned" || cmd === "session_set_archived") return;
      return new Promise(() => {});
    });
  } finally {
    hub.mockRestore();
  }
}, 30_000);

it("verifies a phone pin in the owner's current project without saving the shell", async () => {
  const hub = vi.spyOn(await import("../features/phoneHub/model/usePhoneHub"), "usePhoneHub");
  const shell = newSession("codex", "/original");
  const owner = { ...shell, cwd: "/moved" };
  const save = vi.fn();
  try {
    await withWorkspace([shell], async () => {
      const update = hub.mock.lastCall![7]!;
      await act(async () => {
        await watchChat(shell.id, owner);
        save.mockClear();
        expect(await update(shell.id, { pinned: true })).toEqual({ accepted: true });
        expect(save).not.toHaveBeenCalled();
      });
    }, [], (cmd, args) => {
      if (cmd === "session_upsert") {
        save();
        return null;
      }
      if (cmd === "session_list_by_project") {
        return (args as { cwd: string }).cwd === owner.cwd
          ? [{ ...owner, createdAt: 1, updatedAt: 2, pinned: true }] : [];
      }
      if (cmd === "session_set_pinned") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    hub.mockRestore();
    resetChatOwnership();
  }
});

it("quietly refuses phone archives of working chats and saved chats with unmerged work", async () => {
  const hub = vi.spyOn(await import("../features/phoneHub/model/usePhoneHub"), "usePhoneHub");
  const live = { ...newSession("codex", "/phone"), runtimeBusy: true };
  const closed = { ...live, id: "closed", branch: "mc/x", worktreeCwd: "/phone-x",
    worktreeMeta: { mergeTarget: "main" }, runtimeBusy: false };
  let unmerged = true;
  let expired = false;
  try {
    await withWorkspace([live], async () => {
      const update = hub.mock.lastCall![7]!;
      expect(await update(live.id, { archived: true })).toEqual({
        accepted: false, error: "This chat is still running. Stop it first",
      });
      expect(await update(closed.id, { archived: true })).toMatchObject({
        accepted: false, error: expect.stringContaining("unmerged work"),
      });
      unmerged = false;
      expect(await update(closed.id, { archived: true }, () => {
        if (expired) throw new Error("Chat request expired");
      })).toEqual({ accepted: false, error: "Chat request expired" });
    }, [], cmd => {
      if (cmd === "session_get") return closed;
      if (cmd === "git_worktree_merge_status") {
        expired = !unmerged;
        return { branch: "mc/x", target: "main", ahead: unmerged ? 1 : 0, dirty: false };
      }
      return new Promise(() => {});
    });
  } finally {
    hub.mockRestore();
  }
}, 30_000);

it("sends quiet archive refusals for unsaved files and open terminals back to the phone", async () => {
  const hub = vi.spyOn(await import("../features/phoneHub/model/usePhoneHub"), "usePhoneHub");
  const session = newSession("codex", "/phone");
  const file = newFileTab("/phone/note", session.cwd);
  const tab = openTerminalTab(openEditorTab(newTab(session.id), file, { pin: true }), newTerminalFile(session.cwd));
  try {
    await withWorkspace([session], async () => {
      const update = hub.mock.lastCall![7]!;
      const { onFileDirtyChange } = pane.mock.lastCall![0];
      await act(async () => {
        onFileDirtyChange(file.id, true);
        expect(await update(session.id, { archived: true })).toMatchObject({
          accepted: false, error: expect.stringContaining("unsaved files"),
        });
      });
      await act(async () => { onFileDirtyChange(file.id, false); });
      expect(await update(session.id, { archived: true })).toMatchObject({
        accepted: false, error: expect.stringContaining("open terminals"),
      });
    }, [], undefined, { tabs: [tab] });
  } finally {
    hub.mockRestore();
  }
}, 30_000);

it("blocks a phone archive on edits and foreground processes even before React renders", async () => {
  const hub = vi.spyOn(await import("../features/phoneHub/model/usePhoneHub"), "usePhoneHub");
  const session = newSession("codex", "/archive");
  const file = newFileTab("/other/note", session.cwd);
  const other = newFileTab("/other/keep", "/other");
  const terminal = newTerminalFile(session.cwd);
  const dock = newTerminalFile("/other");
  try {
    await withWorkspace([session], async () => {
      const archive = hub.mock.lastCall![6]!;
      const { onFileDirtyChange, onTerminalMetaChange } = pane.mock.lastCall![0];
      await act(async () => {
        // Checked in the same batch, so neither report has rendered yet.
        onFileDirtyChange(file.id, true);
        expect(archive(session.cwd)).toEqual({ accepted: false, error: "A file in this project has unsaved changes on the Mac" });
        onFileDirtyChange(file.id, false);
        for (const { id } of [terminal, dock]) {
          onTerminalMetaChange!(id, { foreground: "vite" });
          expect(archive(session.cwd)).toEqual({ accepted: false, error: "A terminal is still running in this project" });
          // A newer report also takes precedence over a tab snapshot that still shows a process.
          onTerminalMetaChange!(id, { foreground: null });
        }
        onFileDirtyChange(other.id, true);
        expect(archive(session.cwd)).toEqual({ accepted: true });
      });
    }, [], undefined, {
      tabs: [newTab(session.id), newEditorWorkspaceTab(file), newTerminalWorkspaceTab(terminal), newEditorWorkspaceTab(other)],
      projectTerminals: [createProjectTerminal(session.cwd, dock)],
    });
  } finally {
    hub.mockRestore();
  }
}, 30_000);

it("marks only finished turns unseen while background runs keep their working mark", async () => {
  const other = newSession("claude", "/repo");
  const turn = { ...newSession("claude", "/repo"), busy: true };
  const props = () => sidebar.mock.lastCall![0];
  await withWorkspace([newSession("codex", "/repo"), other, turn], async () => {
    await reportRun(turn.id);
    await act(async () => { pane.mock.lastCall![0].onStop(turn.id); });
    expect(props().busySessionIds.has(turn.id)).toBe(true);
    expect(props().unseenFinishedIds).toEqual(new Set([turn.id]));
    await reportRun(other.id);
    expect(props().busySessionIds.has(other.id)).toBe(true);
    await reportRun(other.id, "end");
    expect(props().busySessionIds.has(other.id)).toBe(false);
    expect(props().unseenFinishedIds).toEqual(new Set([turn.id]));
  });
}, 30_000);

it("reads a chat's saved state again when it is opened: another window may have changed it", async () => {
  const chat = await import("../features/sessions/data/chatStateStore");
  const open = newSession("codex", "/repo");
  const closed = newSession("codex", "/repo");
  closed.blocks.push({ id: "q", role: "user", text: "Hello" });
  // What this window read when it started. The other window has sent it since.
  const atStart = { [closed.id]: { text: "sent from the other window", attachmentsJson: "[]" } };
  const reads: string[] = [];
  chat.setChatStateBackend({
    loadAll: async () => ({ runtimes: {}, drafts: atStart }),
    loadOne: async (key) => {
      reads.push(key);
      return {};
    },
    setRuntime: async () => undefined,
    removeRuntime: async () => undefined,
    setDraft: async () => undefined,
    removeDraft: async () => undefined,
    storeAttachment: async () => "/data/file",
  });
  await chat.loadSavedChatState();
  expect(getComposerDraft(closed.id)).toBe("sent from the other window");
  try {
    await withWorkspace([open], async () => {
      // Prefetched, so the open comes from the cache and not a fresh read.
      await act(async () => sidebar.mock.lastCall![0].onPrefetchSession!(closed.id));
      await act(async () => sidebar.mock.lastCall![0].onSelectSession(closed.id));
      expect(reads).toContain(closed.id);
      expect(pane.mock.lastCall![0].sessions.map((session) => session.id)).toContain(closed.id);
      expect(getComposerDraft(closed.id)).toBeUndefined();
    }, [], (cmd) => {
      if (cmd === "session_get") return closed;
      if (cmd === "session_list_by_project") return [closed];
      return new Promise(() => {});
    });
  } finally {
    chat.resetSavedChatState();
  }
}, 30_000);

it("accepts a first report from an unvisited project only for a saved, unarchived chat", async () => {
  const saved = newSession("claude", "/unvisited");
  const archived = newSession("claude", saved.cwd);
  const deleted = newSession("claude", saved.cwd);
  const replies: boolean[] = [];
  await withWorkspace([newSession("codex", "/repo")], async () => {
    // The transcript was prefetched before deletion. The current listing omits it.
    await act(async () => sidebar.mock.lastCall![0].onPrefetchSession!(deleted.id));
    await reportRun(saved.id);
    await reportRun(archived.id);
    await reportRun(deleted.id);
    await reportRun("missing");
    expect(replies).toEqual([true, false, false, false]);
    expect(sidebar.mock.lastCall![0].busySessionIds).toEqual(new Set([saved.id]));
    expect(pane.mock.lastCall![0].sessions).toHaveLength(1);
  }, [], (cmd, args) => {
    const { sessionId, cwd, response } = args as { sessionId: string; cwd: string; response: { ok: boolean } };
    if (cmd === "control_reply") return replies.push(response.ok);
    if (cmd === "session_get") return [saved, archived, deleted].find((s) => s.id === sessionId) ?? null;
    if (cmd === "session_list_by_project" && cwd === saved.cwd)
      return [saved, { ...archived, archived: true }];
    return new Promise(() => {});
  });
}, 30_000);

it("keeps a first report from another project when a purge lands mid-read", async () => {
  const saved = newSession("claude", "/unvisited");
  const purged = { ...newSession("claude", "/purged"), createdAt: 1, updatedAt: 1 };
  const replies: boolean[] = [];
  let finishRead: (session: Session) => void = () => {};
  await withWorkspace([newSession("codex", "/repo")], async () => {
    await reportRun(saved.id);
    await act(async () => sidebar.mock.lastCall![0].onRemoveProject!(purged.cwd, { purgeData: true }));
    await act(async () => finishRead(saved));
    expect(replies).toEqual([true]);
    expect(sidebar.mock.lastCall![0].busySessionIds).toEqual(new Set([saved.id]));
  }, [purged], (cmd, args) => {
    const { cwd, response } = args as { cwd: string; response: { ok: boolean } };
    if (cmd === "control_reply") return replies.push(response.ok);
    if (cmd === "session_get") return new Promise<Session>((resolve) => { finishRead = resolve; });
    if (cmd === "session_list_by_project" && cwd === saved.cwd) return [saved];
    return new Promise(() => {});
  });
}, 30_000);

it("rejects a first report whose project was purged while it was being read", async () => {
  const saved = newSession("claude", "/purged");
  const row = { ...newSession("claude", "/purged"), createdAt: 1, updatedAt: 1 };
  const replies: boolean[] = [];
  let finishList: (rows: Session[]) => void = () => {};
  let listings = 0;
  let purging = false;
  await withWorkspace([newSession("codex", "/repo")], async () => {
    await reportRun(saved.id);
    expect(listings).toBe(1);
    purging = true;
    await act(async () => sidebar.mock.lastCall![0].onRemoveProject!(row.cwd, { purgeData: true }));
    // Storage finishes the purge before the older listing comes back.
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
    await act(async () => finishList([saved]));
    expect(replies).toEqual([false]);
    expect(sidebar.mock.lastCall![0].busySessionIds.has(saved.id)).toBe(false);
  }, [row], (cmd, args) => {
    const { cwd, response } = args as { cwd: string; response: { ok: boolean } };
    if (cmd === "control_reply") return replies.push(response.ok);
    if (cmd === "session_get") return saved;
    if (cmd === "session_list_by_project" && cwd === saved.cwd) {
      if (listings++) return [];
      return new Promise<Session[]>((resolve) => { finishList = resolve; });
    }
    // Let the purge's own storage calls finish.
    return purging ? undefined : new Promise(() => {});
  });
}, 30_000);

it("rejects late reports from purged history while storage deletion is pending", async () => {
  const row = { ...newSession("claude", "/purged"), createdAt: 1, updatedAt: 1 };
  const props = () => sidebar.mock.lastCall![0];
  const replies: boolean[] = [];
  await withWorkspace([newSession("codex", "/repo")], async () => {
    await reportRun(row.id);
    expect(props().busySessionIds.has(row.id)).toBe(true);
    await act(async () => props().onRemoveProject!(row.cwd, { purgeData: true }));
    await reportRun(row.id);
    expect(replies).toEqual([true, false]);
    expect(props().busySessionIds.has(row.id)).toBe(false);
  }, [row], (cmd, args) => {
    if (cmd === "control_reply") return replies.push((args as { response: { ok: boolean } }).response.ok);
    return new Promise(() => {});
  });
}, 30_000);

it.each(["archived", "deleted"])("drops a detached run when refreshed history shows its chat was %s", async (status) => {
  const row = { ...newSession("claude", "/repo"), createdAt: 1, updatedAt: 1 };
  let refresh!: (rows: SessionSummary[]) => void;
  const history = new Promise<SessionSummary[]>((resolve) => { refresh = resolve; });
  let lists = 0;
  const props = () => sidebar.mock.lastCall![0];
  await withWorkspace([newSession("codex", row.cwd)], async () => {
    await reportRun(row.id);
    expect(props().busySessionIds.has(row.id)).toBe(true);
    await act(async () => refresh(status === "archived" ? [{ ...row, archived: true }] : []));
    expect(props().busySessionIds.has(row.id)).toBe(false);
  }, [], (cmd) => {
    if (cmd === "session_get") return row;
    if (cmd === "session_list_by_project") return ++lists === 1 ? history : [row];
    return new Promise(() => {});
  });
}, 30_000);

it("keeps overlapping reports in order for a detached chat", async () => {
  const row = { ...newSession("claude", "/other"), createdAt: 1, updatedAt: 1 };
  const replies: string[][] = [];
  await withWorkspace([newSession("codex", "/repo")], async () => {
    await reportRun(row.id);
    await act(async () => {
      await Promise.all([sendReport(row.id, "end"), sendReport(row.id, "start", "next")]);
    });
    expect(replies).toEqual([["r"], [], ["next"]]);
  }, [row], (cmd, args) => {
    if (cmd !== "control_reply") return new Promise(() => {});
    const { response } = args as { response: { result: { runs: { id: string }[] } } };
    return replies.push(response.result.runs.map((run) => run.id));
  });
}, 30_000);

it("opens a suggested Mono with an unsent prompt after its existing draft", async () => {
  const source = newSession("codex", "/repo");
  const target = newSession("codex", "/mono");
  const mono = createMono();
  saveMonoSessionId(mono.id, target.id);
  setComposerDraft(source.id, "Keep this");
  setComposerDraft(target.id, "In progress");
  try {
    await withWorkspace([source, target], async () => {
      const props = () => pane.mock.lastCall![0];
      const before = props().composerFocusToken;
      await act(async () => props().onOpenMono!(mono.id, "Fix this conflict in /repo."));
      expect(getComposerDraft(source.id)).toBe("Keep this");
      expect(getComposerDraft(target.id)).toBe("In progress\nFix this conflict in /repo.");
      expect(props().composerFocusToken).toBeGreaterThan(before ?? 0);
      expect(document.activeElement).toBeInstanceOf(HTMLTextAreaElement);
      expect((document.activeElement as HTMLTextAreaElement).value).toBe(getComposerDraft(target.id));
      expect(props().sessions.find((s) => s.id === target.id)?.blocks).toEqual([]);
    });
  } finally {
    clearComposerDraft(source.id);
    clearComposerDraft(target.id);
    removeMono(mono.id);
  }
}, 30_000);

it("runs a Mono's messages on its session runtime and shows a follow-up at once", async () => {
  const chat = newSession("claude", "/mono");
  chat.workspaceMode = "current";
  const mono = createMono();
  saveMonoSessionId(mono.id, chat.id);
  const props = () => pane.mock.lastCall![0];
  const session = () => props().sessions.find((s) => s.id === chat.id)!;
  const runtimes = await import("../features/sessions/runtime/appRuntimes");
  // The first turn never gets its answer, so the second message has to wait.
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockReturnValue(new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => { void props().onSubmit(chat.id, "first", []); });
      await vi.waitFor(() => expect(runtimes.runtimeFor(chat.id)?.snapshot().turn?.request.text).toBe("first"));
      await act(async () => { void props().onSubmit(chat.id, "second", []); });
      const state = runtimes.runtimeFor(chat.id)!.snapshot();
      const waiting = [...state.pendingSteers, ...state.queue];
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({ text: "second", blockId: waiting[0].id });
      const bubbles = session().blocks.filter((block) => block.role === "user");
      expect(bubbles.map((block) => block.text)).toEqual(["first", "second"]);
      expect(bubbles[1].id).toBe(waiting[0].id);
      // Nothing of the window's own queue code took it as well.
      // The runtime shows its own queue in the chat; a follow-up that joined
      // the turn is in neither. No second copy from the window's queue code.
      expect(session().queuedMessages?.filter((row) => row.text === "second") ?? [])
        .toHaveLength(state.queue.length);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "mono" };
      if (cmd === "session_checkpoint_begin_turn") return;
      return new Promise(() => {});
    });
  } finally {
    harness.mockRestore();
    // Its turn never ends, so the wait for it is not awaited.
    void runtimes.disposeRuntime(chat.id, true);
    removeMono(mono.id);
  }
}, 30_000);

it("keeps a busy Mono's message for the agent it just picked in the running turn's queue", async () => {
  const chat = newSession("claude", "/mono");
  chat.workspaceMode = "current";
  const mono = createMono();
  saveMonoSessionId(mono.id, chat.id);
  const props = () => pane.mock.lastCall![0];
  const session = () => props().sessions.find((s) => s.id === chat.id)!;
  const runtimes = await import("../features/sessions/runtime/appRuntimes");
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockReturnValue(new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => { void props().onSubmit(chat.id, "first", []); });
      await vi.waitFor(() => expect(runtimes.runtimeFor(chat.id)?.snapshot().turn?.request.text).toBe("first"));
      await act(async () => props().onModelChange(chat.id, "codex", "gpt-5.5"));
      expect(session().pendingSwitch).toMatchObject({ from: "claude" });
      await act(async () => { void props().onSubmit(chat.id, "for the new agent", []); });
      // It waits for the turn to end, not joined to the old agent's turn,
      // and the queue the chat shows is the one that holds it.
      const state = runtimes.runtimeFor(chat.id)!.snapshot();
      expect(state.pendingSteers).toHaveLength(0);
      expect(state.queue.map((row) => row.text)).toEqual(["for the new agent"]);
      expect(session().queuedMessages?.map((row) => row.text)).toEqual(["for the new agent"]);
      const bubbles = session().blocks.filter((block) => block.role === "user");
      expect(bubbles.map((block) => block.text)).toEqual(["first", "for the new agent"]);
      expect(bubbles[1].id).toBe(state.queue[0].blockId);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "mono" };
      if (cmd === "session_checkpoint_begin_turn") return;
      return new Promise(() => {});
    });
  } finally {
    harness.mockRestore();
    void runtimes.disposeRuntime(chat.id, true);
    removeMono(mono.id);
  }
}, 30_000);

it("reveals an open chat in another project from an approval over an app view", async () => {
  const sessions = [newSession("codex", "/tmp/a"), newSession("codex", "/tmp/b")];
  await withWorkspace(sessions, async () => {
    const views = [
      ["onOpenSettings", "settingsOpen"],
      ["onOpenInbox", "inboxActive"],
      ["onSearch", "searchActive"],
      ["onOpenNotes", "notesActive"],
      ["onOpenAutomations", "automationsActive"],
      ["onOpenLearn", "learnActive"],
      ["onOpenRunpod", "runpodActive"],
      ["onOpenPlay", "playActive"],
    ] as const;
    for (const [index, [open, active]] of views.entries()) {
      const target = sessions[(index + 1) % 2];
      await act(async () => sidebar.mock.lastCall![0][open]!());
      expect(sidebar.mock.lastCall![0][active]).toBe(true);
      await act(async () => toasts.mock.lastCall![0].onFocusSession(target.id));
      expect.soft(lastProjectPath()).toBe(target.cwd);
      expect.soft(sidebar.mock.lastCall![0]).toMatchObject({
        [active]: false,
        cwd: target.cwd,
        activeSessionId: target.id,
      });
    }
  });
}, 30_000);

it("undoes an older rewind by id without clearing a newer bar, then undoes the bar", async () => {
  const chat = newSession("codex", "/repo");
  chat.worktreeCwd = "/work";
  chat.blocks = [
    { id: "hidden", role: "user", text: "internal", internal: true },
    { id: "first", role: "user", text: "one", checkpointTurnId: "t1" },
    { id: "reply", role: "assistant", text: "ok" },
    { id: "second", role: "user", text: "two", checkpointTurnId: "t2" },
  ];
  const props = () => pane.mock.lastCall![0];
  const session = () => props().sessions.find((s) => s.id === chat.id)!;
  const undos: unknown[] = [];
  pane.mockImplementation(function Pane() {
    useSessionTurns(chat.id, false, "/work");
    return null;
  });
  try {
    await withWorkspace([chat], async () => {
      await act(async () => props().onRewindCode!(chat.id, "second"));
      await act(async () => props().onUndoRewind!(chat.id, "older"));
      expect(undos).toEqual([{ sessionId: chat.id, cwd: "/work", undoId: "older" }]);
      expect(session().codeRewind?.undoId).toBe("latest");
      expect(session().pendingRewindNotes).toEqual([
        { kind: "rewind", undoId: "latest", messageNumber: 2 },
        { kind: "undo", undoId: "older", messageNumber: 1 },
      ]);
      await act(async () => props().onUndoRewind!(chat.id));
      expect(undos[1]).toEqual({ sessionId: chat.id, cwd: "/work", undoId: "latest" });
      expect(session().codeRewind).toBeUndefined();
      expect(session().pendingRewindNotes).toEqual([
        { kind: "undo", undoId: "older", messageNumber: 1 },
      ]);
    }, [], (cmd, args) => {
      if (cmd === "session_checkpoint_turns") return [];
      if (cmd === "session_checkpoint_rewinds") {
        return undos.length ? [] : [{ undoId: "older", turnId: "t1", files: 1, createdAt: 1 }];
      }
      if (cmd === "session_checkpoint_rewind_undo") undos.push(args);
      if (cmd === "session_checkpoint_rewind" || cmd === "session_checkpoint_rewind_undo") {
        return { undoId: "latest", files: ["a.txt"], headMoved: false };
      }
      return new Promise(() => {});
    });
  } finally {
    pane.mockImplementation(() => null);
  }
}, 30_000);

it.each(["message", "plan build"])("consumes the saved notes and bar on the next %s", async (send) => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one", checkpointTurnId: "t1" }];
  if (send === "plan build") chat.blocks.push({ id: "plan", role: "plan", text: "Fix it" });
  chat.codeRewind = { undoId: "latest", messageNumber: 1, files: 1 };
  chat.pendingRewindNotes = [
    { kind: "undo", undoId: "older", messageNumber: 1 },
    { kind: "rewind", undoId: "latest", messageNumber: 1 },
  ];
  const props = () => pane.mock.lastCall![0];
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockImplementation(() => new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => {
        if (send === "plan build") props().onBuildPlan(chat.id, "plan");
        else props().onSubmit(chat.id, "next", []);
      });
      const prompt = send === "plan build" ? buildPlanPrompt("Fix it") : "next";
      expect(harness.mock.lastCall?.[0].text).toContain(
        `${undoRewindNote(1)}\n\n${rewindNote(1)}\n\n${prompt}`,
      );
      const session = props().sessions.find((s) => s.id === chat.id)!;
      expect(session.codeRewind).toBeUndefined();
      expect(session.pendingRewindNotes).toBeUndefined();
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "repo" };
      if (cmd === "session_checkpoint_begin_turn") return;
      return new Promise(() => {});
    });
  } finally {
    harness.mockRestore();
  }
}, 30_000);

it("queues a note for the agent when an undo is refused, and still shows the refusal", async () => {
  const chat = newSession("codex", "/repo");
  chat.worktreeCwd = "/work";
  chat.blocks = [{ id: "first", role: "user", text: "one", checkpointTurnId: "t1" }];
  const props = () => pane.mock.lastCall![0];
  const session = () => props().sessions.find((s) => s.id === chat.id)!;
  const refusal =
    "Cannot undo this rewind: files changed since it (a.txt). Commit them first, then undo again.";
  pane.mockImplementation(function Pane() {
    useSessionTurns(chat.id, false, "/work");
    return null;
  });
  try {
    await withWorkspace([chat], async () => {
      await vi.waitFor(() => expect(rewindTurnId(chat.id, "/work", "older")).toBe("t1"));
      let shown: unknown;
      await act(async () => {
        shown = await props().onUndoRewind!(chat.id, "older").catch((error: unknown) => error);
      });
      expect((shown as Error).message).toBe(refusal);
      expect(session().pendingRewindNotes).toEqual([
        {
          kind: "refused",
          undoId: "older",
          messageNumber: 1,
          reason: "files changed since it (a.txt). Commit them first, then undo again.",
        },
      ]);
    }, [], (cmd) => {
      if (cmd === "session_checkpoint_turns") return [];
      if (cmd === "session_checkpoint_rewinds") {
        return [{ undoId: "older", turnId: "t1", files: 1, createdAt: 1 }];
      }
      if (cmd === "session_checkpoint_rewind_undo") throw refusal;
      return new Promise(() => {});
    });
  } finally {
    pane.mockImplementation(() => null);
  }
}, 30_000);

it("keeps the notes for the next message when the send fails", async () => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one", checkpointTurnId: "t1" }];
  chat.codeRewind = { undoId: "latest", messageNumber: 1, files: 1 };
  chat.pendingRewindNotes = [{ kind: "rewind", undoId: "latest", messageNumber: 1 }];
  const props = () => pane.mock.lastCall![0];
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockRejectedValue(new Error("rate limited"));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => props().onSubmit(chat.id, "next", []));
      expect(harness.mock.lastCall?.[0].text).toContain(`${rewindNote(1)}\n\nnext`);
      await vi.waitFor(() => {
        const session = props().sessions.find((s) => s.id === chat.id)!;
        expect(session.pendingRewindNotes).toEqual([
          { kind: "rewind", undoId: "latest", messageNumber: 1, maybeHeard: true },
        ]);
        expect(session.codeRewind).toBeUndefined();
      });
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "repo" };
      if (cmd === "session_checkpoint_begin_turn") return;
      return new Promise(() => {});
    });
  } finally {
    harness.mockRestore();
  }
}, 30_000);

it("rechecks blocking chats before sending a commit request to another tab", async () => {
  const chat = (title: string): Session => ({
    ...newSession("codex", "/repo"),
    title, branch: "mc/shared", worktreeCwd: "/repo-worktrees/shared",
    blocks: [{ id: "first", role: "user", text: title }],
  });
  const mine = { ...chat("Merge"), mergeTarget: "main" };
  const b = chat("Edit file B");
  const c = chat("Edit file C");
  const props = () => pane.mock.lastCall![0];
  const session = (id: string) => props().sessions.find((s) => s.id === id)!;
  await withWorkspace([mine, b, c], async () => {
    const { onMergeBack, onAskChatsToCommit } = props();
    const result = await onMergeBack!(mine.id);
    expect(result.askChats).toEqual([b.id, c.id]);
    expect(result.reason).toContain('Working here: "Edit file B", "Edit file C".');
    let asked: number | Promise<number> | undefined;
    await act(async () => {
      asked = onAskChatsToCommit!("rewind", [b.id]);
    });
    expect(asked).toBe(1);
    expect(session(b.id).blocks.at(-1)?.text).toBe(commitRequest("rewind"));
    expect(session(b.id).busy).toBe(true);
    // B is mid-turn now, so asking it again reaches nobody.
    await act(async () => {
      asked = onAskChatsToCommit!("rewind", [b.id]);
    });
    expect(asked).toBe(0);
    await act(async () => {
      asked = onAskChatsToCommit!("merge", result.askChats!);
    });
    expect(asked).toBe(1);
    expect(session(b.id).queuedMessages ?? []).toEqual([]);
    expect(session(b.id).blocks).toHaveLength(2);
    expect(session(c.id).blocks.at(-1)?.text).toBe(commitRequest("merge"));
    expect(session(mine.id).blocks).toHaveLength(1);
  }, [], (cmd) => {
    if (cmd === "harness_kill") return null;
    if (cmd === "git_worktree_merge_back") {
      return { status: "blocked", reason: `Cannot merge: files changed. [chats:${b.id},${c.id}]` };
    }
    return new Promise(() => {});
  });
}, 30_000);

it("keeps habit limits on quota resume and handoff but clears relay limits on a typed turn", async () => {
  const habitTurn = { runtimeMode: "supervised", clientOnly: true } as const;
  const limited = (): Session => ({
    ...newSession("codex", "/tmp/a"),
    worktreeCwd: "/tmp/a-worktree",
    blocks: [{ id: "u1", role: "user", text: "Review this" }],
    usageLimit: {},
    habitTurn,
  });
  const [resume, handoff, typed] = [limited(), limited(), limited()];
  const props = () => pane.mock.lastCall![0];
  await withWorkspace([resume, handoff, typed], async () => {
    await act(async () => props().onUsageLimitResume(resume.id));
    await act(async () => props().freshHandoff!.onHandOff(handoff.id));
    await act(async () => { props().onSubmit(typed.id, CONTINUE_PROMPT, []); });
    const sessions = props().sessions;
    expect(sessions.find((s) => s.id === resume.id)).toMatchObject({ habitTurn, usageLimit: undefined });
    expect(sessions.find((s) => s.handedOffFrom?.sessionId === handoff.id))
      .toMatchObject({ habitDelegation: habitTurn });
    expect(sessions.find((s) => s.id === typed.id)).toMatchObject({ habitTurn: undefined, usageLimit: undefined });
  });
}, 30_000);

it("restores learning and Runpod tabs after settings and opens an unsent tutor draft in the course folder", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockWindows("main");
  mockIPC(() => new Promise(() => {}), { shouldMockEvents: true });
  const root = createRoot(document.createElement("div"));
  const props = () => sidebar.mock.lastCall![0];
  try {
    const { default: App } = await import("./App");
    const session = newSession("codex", "/tmp/a");
    const tab = newTab(session.id);
    await act(async () => root.render(createElement(App, {
      resumed: { sessions: [session], tabs: [tab], activeTabId: tab.id, projectCwd: session.cwd },
    })));
    for (const [open, active] of [["onOpenPlay", "playActive"], ["onOpenLearn", "learnActive"], ["onOpenRunpod", "runpodActive"]] as const) {
      await act(async () => props()[open]!());
      await act(async () => props().onOpenSettings!());
      expect(props()[active]).toBe(false);
      await act(async () => props().onCloseSettings!());
      expect(props()[active]).toBe(true);
    }
    const detail = { cwd: "/tmp/demo", title: "Learn · Demo", prompt: "Demo prompt" };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LEARN_CHAT_EVENT, { detail }));
    });
    expect(props()).toMatchObject({ cwd: detail.cwd, learnActive: false, runpodActive: false, playActive: false, tab: "sessions" });
    const draft = pane.mock.lastCall![0].sessions.find((s) => s.id === props().activeSessionId);
    expect(draft).toMatchObject({ title: detail.title, cwd: detail.cwd, composerSeed: detail.prompt, blocks: [] });
    expect(draft?.busy).toBeFalsy();
  } finally {
    await act(async () => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
    clearMocks();
    vi.unstubAllGlobals();
  }
}, 30_000);

it("opens Runpod from the footer without Learn, restores its tab, and leaves on Escape or a new chat", async () => {
  const inset = loadInsetLayout();
  forceAllFeaturesOn(false);
  saveInsetLayout(true);
  runpod.mockClear();
  runpodChip.mockClear();
  const props = () => sidebar.mock.lastCall![0];
  try {
    await withWorkspace([newSession("codex", "/repo")], async () => {
      expect(props().onOpenLearn).toBeUndefined();
      expect(runpod).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(runpodChip).toHaveBeenCalled());
      await act(async () => runpodChip.mock.lastCall![0].onOpen!());
      await vi.waitFor(() => expect(runpod).toHaveBeenCalledWith({ active: true, projectCwd: "/repo", clientProject: false }, undefined));
      expect(props()).toMatchObject({ runpodActive: true, learnActive: false, playActive: false });
      const tab = () => document.querySelector<HTMLButtonElement>('[data-title-tab-id="app-view:runpod"] [data-title-tab]')!;
      expect(tab().textContent).toContain("Runpod");
      await act(async () => props().onOpenSettings!());
      expect(props().runpodActive).toBe(false);
      await act(async () => props().onCloseSettings!());
      expect(props().runpodActive).toBe(true);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(props().runpodActive).toBe(false);
      await act(async () => tab().click());
      expect(props().runpodActive).toBe(true);
      await act(async () => props().onNew());
      expect(props().runpodActive).toBe(false);
    });
  } finally {
    forceAllFeaturesOn(true);
    saveInsetLayout(inset);
  }
}, 30_000);

it("passes the resolved private-project flag to Runpod", async () => {
  const policy = vi.spyOn(await import("../features/agent-app/data/operatorPolicyStore"), "loadOperatorPolicy")
    .mockResolvedValue({ version: 1, clientFolders: ["/client"], projects: {} });
  const client = vi.spyOn(await import("../features/orchestration/model/modelAvailability"), "windowProjectClient")
    .mockResolvedValue(true);
  try {
    await withWorkspace([newSession("codex", "/client")], async () => {
      await act(async () => sidebar.mock.lastCall![0].onOpenRunpod!());
      await vi.waitFor(() => expect(runpod.mock.lastCall![0]).toEqual({ active: true, projectCwd: "/client", clientProject: true }));
    });
  } finally {
    policy.mockRestore();
    client.mockRestore();
  }
}, 30_000);

it("starts and reveals a Runpod setup chat at once and ignores repeat events for two seconds", async () => {
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockResolvedValue({ cwd: "/personal", harness: "codex", model: "gpt-5.5", providerAccountId: "login", accountPick: { chip: "Auto", reason: "Usage left" } });
  const launches = await import("./model/quickLaunchSession");
  const original = launches.acceptQuickLaunch;
  const submit = vi.fn(() => true);
  const launch = vi.spyOn(launches, "acceptQuickLaunch").mockImplementation((request, id, workspace, ...rest) =>
    original(request, id, { ...workspace, submit }, ...rest));
  let now = Date.now();
  const time = vi.spyOn(Date, "now").mockImplementation(() => now);
  const props = () => sidebar.mock.lastCall![0];
  const request = { harness: "codex", modelSettings: { effort: "high" }, need: "Sort my notes", temporary: true };
  const send = () => window.dispatchEvent(new CustomEvent(RUNPOD_CHAT_EVENT, { detail: request }));
  try {
    await withWorkspace([newSession("codex", "/client")], async () => {
      await act(async () => props().onOpenRunpod!());
      await act(async () => { send(); send(); });
      expect(selector).toHaveBeenCalledTimes(1);
      expect(selector.mock.calls[0][0]).toMatchObject({ harness: "codex", projectCwd: "/client" });
      expect(launch).toHaveBeenCalledTimes(1);
      const [launched, id] = launch.mock.calls[0];
      expect(launched).toEqual({
        cwd: "/personal", harness: "codex", model: "gpt-5.5", reveal: true, runtimeMode: "full-access",
        modelSettings: { effort: "high" },
        prompt: setupPrompt(!!getHarness("codex")?.respondQuestion, request),
        sessionPatch: { title: RUNPOD_CHAT_TITLE, providerAccountId: "login", accountPick: { chip: "Auto", reason: "Usage left" } },
      });
      expect(submit).toHaveBeenCalledWith(id, launched.prompt, []);
      expect(props()).toMatchObject({ cwd: "/personal", activeSessionId: id, runpodActive: false, tab: "sessions" });
      expect(pane.mock.lastCall![0].sessions.find((session) => session.id === id))
        .toMatchObject({ title: RUNPOD_CHAT_TITLE, quickLaunchAccepted: true, runtimeMode: "full-access" });
      now += 1_999;
      await act(async () => { send(); });
      expect(launch).toHaveBeenCalledTimes(1);
      now += 1;
      await act(async () => { send(); });
      expect(launch).toHaveBeenCalledTimes(2);
      expect(launch.mock.calls[1][1]).not.toBe(id);
    });
  } finally {
    selector.mockRestore();
    launch.mockRestore();
    time.mockRestore();
  }
}, 30_000);

it.each(["selection", "launch"])("reports a failed Runpod setup %s", async (stage) => {
  const error = new Error("Setup unavailable");
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockResolvedValue({ cwd: "/personal", harness: "codex", model: "gpt-5.5" });
  if (stage === "selection") selector.mockRejectedValue(error);
  const launch = vi.spyOn(await import("./model/quickLaunchSession"), "acceptQuickLaunch").mockRejectedValue(error);
  const dialog = vi.spyOn(await import("@tauri-apps/plugin-dialog"), "message").mockResolvedValue();
  const report = vi.spyOn(await import("../platform/errors/report"), "report").mockImplementation(() => {});
  try {
    await withWorkspace([newSession("codex", "/repo")], async () => {
      await act(async () => { window.dispatchEvent(new CustomEvent(RUNPOD_CHAT_EVENT, { detail: {} })); });
      expect(dialog).toHaveBeenCalledWith("Error: Setup unavailable", { title: "Could not start Runpod setup", kind: "error" });
      expect(report).toHaveBeenCalledWith(error, "runpod.setup-chat");
      if (stage === "selection") expect(launch).not.toHaveBeenCalled();
    });
  } finally {
    selector.mockRestore();
    launch.mockRestore();
    dialog.mockRestore();
    report.mockRestore();
  }
}, 30_000);
