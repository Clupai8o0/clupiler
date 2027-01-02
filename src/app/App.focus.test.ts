// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetChatOwnership } from "../features/sessions/owner/chatOwnership";
import { RUNS_IN_ANOTHER_WINDOW } from "../features/sessions/owner/chatOwnershipTauri";
import { watchChats } from "../features/sessions/owner/testing/watchChats";
import { registerRemoteSessionActions } from "../features/connections/model/remoteSessionActions";
import { newAutomationDraft } from "../features/automations/model/automations";
import type { InboxItem } from "../features/inbox/model/githubTasks";
import { formatSessionTitle, newSession, type Session } from "../features/sessions/model/session";
import type { SessionSummary } from "../features/sessions/data/sessionStore";
import { CONTINUE_PROMPT, type ResumedWorkspace } from "../features/sessions/model/inFlight";
import { commitRequest } from "../features/sessions/model/rewindBlocked";
import { watchChat } from "../features/sessions/owner/testing/watchChat";
import { buildPlanPrompt } from "../features/sessions/model/plan";
import { rewindNote, undoRewindNote } from "../features/sessions/model/turnHistory";
import { rewindTurnId, useSessionTurns } from "../features/sessions/ui/useSessionTurns";
import { lastProjectPath } from "../features/projects/model/recents";
import { createProjectTerminal } from "../features/projects/model/projectTerminal";
import { newEditorWorkspaceTab, newFileTab, newTab, newTerminalFile, newTerminalWorkspaceTab,
  openEditorTab, openTerminalTab } from "../features/workspace/model/layout";
import { LEARN_CHAT_EVENT } from "../features/learning/model/tutor";
import { requestRunpodChat } from "../features/runpod/model/setupChat";
import { RUNPOD_NOTE } from "../features/runpod/model/runpodGuide";
import type { RunpodRun } from "../features/runpod/model/runpodApi";
import { createMono, monoLook, removeMono, saveMonoSessionId } from "../features/monos/model/mono";
import { getHarness } from "../integrations/harness/core/registry";
import { clearComposerDraft, getComposerDraft, setComposerAttachments, setComposerDraft, setComposerStash } from "../features/sessions/model/draftCache";
import { forceAllFeaturesOn } from "../features/switches/model/featureSwitches";
import { loadInsetLayout, saveInsetLayout } from "../features/settings/model/appearance";

type SidebarProps = ComponentProps<typeof import("./shell/Sidebar").Sidebar>;
type PaneProps = ComponentProps<typeof import("../features/workspace/ui/PaneTree").PaneTree>;
type InboxProps = ComponentProps<typeof import("../features/inbox/ui/InboxView").InboxView>;
type AutomationProps = ComponentProps<typeof import("../features/automations/ui/AutomationsView").AutomationsView>;
type MonoProps = ComponentProps<typeof import("../features/monos/ui/MonoSettingsDialog").MonoSettingsDialog>;
const { inbox, automations, monoSettings } = vi.hoisted(() => ({
  inbox: vi.fn((_props: InboxProps) => null),
  automations: vi.fn((_props: AutomationProps) => null),
  monoSettings: vi.fn((_props: MonoProps) => null),
}));
const { sidebar, toasts, pane, runpodProgress, runpodChip } = vi.hoisted(() => ({
  sidebar: vi.fn((_props: SidebarProps) => null),
  pane: vi.fn((_props: PaneProps) => null),
  toasts: vi.fn((_props: { onFocusSession: (id: string) => void }) => null),
  runpodProgress: vi.fn((_props: { footerHidden: boolean; onOpenChat: (id: string) => void }) => null),
  runpodChip: vi.fn((_props: { variant: string; onOpenChat: (id: string) => void }) => null),
}));
vi.mock("./shell/Sidebar", () => ({ Sidebar: sidebar }));
vi.mock("../features/sessions/ui/ApprovalToasts", () => ({ ApprovalToasts: toasts }));
vi.mock("../features/workspace/ui/PaneTree", () => ({ PaneTree: pane }));
vi.mock("../features/terminal/ui/ProjectTerminalDock", () => ({ ProjectTerminalDock: () => null }));
vi.mock("../features/settings/ui/SettingsView", () => ({ SettingsView: () => null }));
vi.mock("../features/inbox/ui/InboxView", () => ({ InboxView: inbox }));
vi.mock("../features/monos/ui/MonoSettingsDialog", () => ({ MonoSettingsDialog: monoSettings }));
vi.mock("../features/search/ui/SearchView", () => ({ SearchView: () => null }));
vi.mock("../features/notes/ui/NotesView", () => ({ NotesView: () => null }));
vi.mock("../features/automations/ui/AutomationsView", () => ({ AutomationsView: automations }));
vi.mock("../features/learning/ui/LearnView", () => ({ LearnView: () => null }));
vi.mock("../features/runpod/ui/RunpodProgressSlot", () => ({ RunpodProgressSlot: runpodProgress }));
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

describe("writers outside a watched chat", () => {
  afterEach(resetChatOwnership);
  const props = () => pane.mock.lastCall![0];
  const shell = () => newSession("codex", "/repo");

  // Exercise the real host the app gives the CLI, without depending on the
  // machine's Operator policy or waiting on the harness.
  async function cli(source: Session) {
    const handle = vi.spyOn(await import("../features/agent-app/model/agentApp"), "handleAgentApp")
      .mockResolvedValue({});
    try {
      await act(async () => emit("monocode-control-request", {
        id: crypto.randomUUID(), requestId: crypto.randomUUID(), sessionId: source.id,
        namespace: "app", action: "sessions.list", input: {},
      }));
      return handle.mock.lastCall![4];
    } finally {
      handle.mockRestore();
    }
  }

  it("reads the owner's conversation, even when given a shell directly", async () => {
    const source = shell();
    const other = shell();
    const live: Session = { ...other, busy: true, blocks: [{ id: "u", role: "user", text: "Live" }] };
    await watchChats(live);
    await withWorkspace([source, other], async () => {
      const host = await cli(source);
      expect(await host.session(other.id)).toEqual(live);
      expect(await host.readConversation!(other, {})).toMatchObject({
        busy: true, turns: [{ user: { text: "Live" } }],
      });
    });
  }, 30_000);

  it("falls back to disk only for reads when the owner has not answered", async () => {
    const source = shell();
    const other = shell();
    const saved = { ...other, title: "Saved" };
    const action = await watchChats(other.id);
    await withWorkspace([source, other], async () => {
      const host = await cli(source);
      const read = vi.spyOn(await import("../features/sessions/data/sessionStore"), "getSession")
        .mockResolvedValue(saved);
      const copy = vi.spyOn(await import("../features/sessions/owner/viewedChat"), "ownersCopy")
        .mockResolvedValue(undefined);
      try {
        expect(await host.session(other.id)).toBe(saved);
        expect((await host.readConversation!(other, {})).title).toBe("Saved");
        await expect(host.send(other.id, "Go", "new")).rejects.toThrow("has not answered");
        await expect(host.draft(other.id, "Go", "new")).rejects.toThrow("has not answered");
        expect(action).not.toHaveBeenCalled();
      } finally {
        copy.mockRestore();
        read.mockRestore();
      }
    });
  }, 30_000);

  it("checks send and draft retries, busy turns and existing drafts on the owner", async () => {
    const source = shell();
    const busy = shell();
    const draft = shell();
    const action = await watchChats(
      { ...busy, busy: true, blocks: [{ id: "u", role: "user", text: "Go", appRequestId: "sent" }] },
      { ...draft, blocks: [{ id: "d", role: "user", text: "Go", draft: true, appRequestId: "held" }] },
    );
    await withWorkspace([source, busy, draft], async () => {
      const host = await cli(source);
      expect(await host.send(busy.id, "Go", "sent")).toEqual({ alreadySubmitted: true });
      expect(await host.draft(draft.id, "Go", "held")).toEqual({ alreadySaved: true, draft: true });
      await expect(host.send(draft.id, "Go", "held")).rejects.toThrow("unsent draft");
      for (const write of [host.send, host.draft]) {
        await expect(write(busy.id, "Different", "sent")).rejects.toThrow("another prompt");
        await expect(write(busy.id, "Go", "new")).rejects.toThrow("busy");
        await expect(write(draft.id, "Go", "new")).rejects.toThrow("already has a draft");
      }
      expect(action).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("keeps the project authorized by the first lookup through send and draft", async () => {
    const source = newSession("codex", "/mono");
    const child = shell();
    const mono = createMono([child.cwd, "/moved"]);
    saveMonoSessionId(mono.id, source.id);
    try {
      await withWorkspace([child, source], async () => {
        const host = await cli(source);
        expect((await host.session(child.id))?.cwd).toBe(child.cwd);
        // Opening a saved chat for the write can first reveal its owner.
        const action = await watchChats({ ...child, cwd: "/moved" });
        await expect(host.send(child.id, "Go", "new")).rejects.toThrow("project");
        await expect(host.draft(child.id, "Go", "new")).rejects.toThrow("project");
        expect(action).not.toHaveBeenCalled();
      }, [], undefined, { tabs: [newTab(child.id)] });
    } finally {
      removeMono(mono.id);
    }
  }, 30_000);

  it("waits for the source Mono's turn before launching a follow-up", async () => {
    const source = newSession("codex", "/mono");
    const child = shell();
    child.blocks.push({ id: "sent", role: "user", text: "Go", appRequestId: "retry" });
    const mono = createMono([child.cwd]);
    saveMonoSessionId(mono.id, source.id);
    await watchChats(source.id);
    const copy = vi.spyOn(await import("../features/sessions/owner/viewedChat"), "ownersCopy")
      .mockResolvedValue(undefined);
    try {
      await withWorkspace([child, source], async () => {
        const host = await cli(source);
        await expect(host.send(child.id, "Go", "retry")).rejects.toThrow("has not answered");
      }, [], undefined, { tabs: [newTab(child.id)] });
    } finally {
      copy.mockRestore();
      removeMono(mono.id);
    }
  }, 30_000);

  it("refuses monitored follow-ups before asking the owner", async () => {
    const source = shell();
    const other = shell();
    const action = await watchChats(other);
    await withWorkspace([source, other], async () => {
      const host = await cli(source);
      await expect(host.send(other.id, "Go", "new", "mono")).rejects.toThrow(
        "A monitored follow-up has to be sent from the window that runs this session.",
      );
      expect(action).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("remembers the owner's title and model on a retry of a queued follow-up", async () => {
    const other = shell();
    const source = newSession("codex", "/mono");
    source.blocks.push({ id: "u", role: "user", text: "Delegate" });
    const mono = createMono([other.cwd]);
    saveMonoSessionId(mono.id, source.id);
    const action = await watchChats({
      ...other, busy: true, title: "Live", model: "current",
      queuedMessages: [{ id: "queued", text: "Go", attachments: [] }],
    });
    try {
      await withWorkspace([other, source], async () => {
        const host = await cli(source);
        await act(async () => {
          expect(await host.send(other.id, "Go", "queued")).toEqual({ alreadySubmitted: true });
        });
        expect(action).not.toHaveBeenCalled();
        const chat = props().sessions.find((s) => s.id === source.id);
        expect(chat?.blocks[0].monoSpawnedSessions).toMatchObject([
          { sessionId: other.id, title: "Live", model: "current" },
        ]);
      }, [], undefined, { tabs: [newTab(other.id)] });
    } finally {
      removeMono(mono.id);
    }
  }, 30_000);

  it("sends drafts with their request id without a pane and awaits refusal", async () => {
    const source = shell();
    const other = shell();
    const action = await watchChats(other);
    await withWorkspace([source, other], async () => {
      const host = await cli(source);
      expect(await host.draft(other.id, "Go", "new")).toEqual({ alreadySaved: false, draft: true });
      expect(action).toHaveBeenCalledWith(other.id, { name: "onSaveDraft", args: ["Go", [], "new", other.cwd] });
      action.mockResolvedValueOnce(false);
      await expect(host.draft(other.id, "Again", "next")).rejects.toThrow("could not accept a draft");
    });
  }, 30_000);

  it("rechecks the MCP project and permission level in the owner", async ({ onTestFinished }) => {
    const other = shell();
    const owner = { ...shell(), runtimeMode: "full-access" as const };
    const moved = { ...shell(), cwd: "/elsewhere", runtimeMode: "supervised" as const };
    const action = await watchChats({ ...other, runtimeMode: "supervised" });
    const ownership = vi.spyOn(await import("../features/sessions/owner/useChatOwnership"), "useChatOwnership");
    onTestFinished(() => ownership.mockRestore());
    await withWorkspace([owner, moved, other], async () => {
      const handle = vi.spyOn(await import("../features/agent-app/model/agentApp"), "handleAgentApp")
        .mockResolvedValue({});
      try {
        await act(async () => emit("monocode-control-request", {
          id: crypto.randomUUID(), requestId: "new", namespace: "mcp", action: "sessions.send",
          mcpCaller: { id: "cli", name: "CLI", level: "supervised", projects: ["/repo"] },
          input: { project: "/repo", sessionId: other.id, prompt: "Go" },
        }));
        await handle.mock.lastCall![4].send(other.id, "Go", "app-mcp-cli-new");
        const passed = action.mock.lastCall![1];
        const { runRelayedAction } = await import("../features/sessions/owner/viewedChat");
        await act(async () => {
          expect(await runRelayedAction(owner.id, passed, true, ownership.mock.lastCall![2].handlers)).toBe(false);
          expect(await runRelayedAction(moved.id, passed, true, ownership.mock.lastCall![2].handlers)).toBe(false);
        });
      } finally {
        handle.mockRestore();
      }
    }, [], (command) => {
      if (command === "operator_policy_load") {
        return null;
      }
      if (command === "operator_path_canonical") {
        return "/repo";
      }
      if (command === "resolve_project_location") {
        return { path: moved.cwd, identity: "moved" };
      }
      return new Promise(() => {});
    });
  }, 30_000);

  it("passes a plain send and stop to the owner without a pane", async () => {
    const source = shell();
    const other = shell();
    const action = await watchChats(other);
    await withWorkspace([source, other], async () => {
      const host = await cli(source);
      expect(await host.send(other.id, "Go", "new")).toEqual({ alreadySubmitted: false });
      await host.stop(other.id);
      expect(action.mock.calls).toEqual([
        [other.id, { name: "onSend", args: ["Go", [], {
          appRequestId: "new", appTarget: { cwd: other.cwd, supervisedMcp: false },
        }] }],
        [other.id, { name: "onStop", args: [] }],
      ]);
    });
  }, 30_000);

  it("posts an artifact to the owner without adding a card to the shell", async () => {
    const other = shell();
    const card = { id: "a", kind: "document", title: "Report" } as const;
    const action = await watchChats(other);
    await withWorkspace([other], async () => {
      const host = await cli(other);
      await host.postArtifact!(other.id, card);
      expect(action).toHaveBeenCalledWith(other.id, { name: "onArtifactCard", args: [card, undefined] });
      action.mockRejectedValueOnce(new Error("That window is closing."));
      await expect(host.postArtifact!(other.id, card)).rejects.toThrow("That window is closing.");
      expect(props().sessions[0].blocks).toEqual([]);
    });
  }, 30_000);

  it("lets a watched Mono read its own transcript after a project move", async () => {
    const mine = shell();
    const other = newSession("codex", "/before");
    const mono = createMono([mine.cwd]);
    saveMonoSessionId(mono.id, other.id);
    await watchChats({ ...other, cwd: "/after", blocks: [{ id: "now", role: "user", text: "New" }] });
    try {
      await withWorkspace([mine, other], async () => {
        const host = await cli(other);
        expect(await host.readConversation!(other, {})).toMatchObject({ turns: [{ user: { text: "New" } }] });
        await expect((await cli(mine)).readConversation!(other, {})).rejects.toThrow("not found in this project");
      }, [], undefined, { tabs: [newTab(mine.id)] });
    } finally {
      removeMono(mono.id);
    }
  }, 30_000);

  it("passes a follow-up link to the watched Mono's live turn", async () => {
    const child = shell();
    child.blocks.push({ id: "sent", role: "user", text: "Go", appRequestId: "retry" });
    const source = newSession("codex", "/mono");
    const mono = createMono([child.cwd]);
    saveMonoSessionId(mono.id, source.id);
    const action = await watchChats({ ...source, blocks: [{ id: "now", role: "user", text: "Delegate" }] });
    try {
      await withWorkspace([child, source], async () => {
        const host = await cli(source);
        expect(await host.send(child.id, "Go", "retry")).toEqual({ alreadySubmitted: true });
        expect(action).toHaveBeenCalledWith(source.id, {
          name: "onMonoLaunch", args: ["now", expect.objectContaining({ sessionId: child.id })],
        });
        expect(props().sessions.find((s) => s.id === source.id)?.blocks).toEqual([]);
      }, [], undefined, { tabs: [newTab(child.id)] });
    } finally {
      removeMono(mono.id);
    }
  }, 30_000);

  it("anchors a watched Mono's artifact on its live turn, not a stale one", async () => {
    const mine = shell();
    const other = newSession("codex", "/mono");
    other.blocks.push({ id: "old", role: "user", text: "Earlier" });
    const mono = createMono([mine.cwd]);
    saveMonoSessionId(mono.id, other.id);
    const action = await watchChats({
      ...other, blocks: [...other.blocks, { id: "now", role: "user", text: "Write the report" }],
    });
    const card = { id: "a", kind: "document", title: "Report" } as const;
    try {
      await withWorkspace([mine, other], async () => {
        const host = await cli(other);
        await host.postArtifact!(other.id, card);
        expect(action).toHaveBeenCalledWith(other.id, { name: "onArtifactCard", args: [card, "now"] });
      }, [], undefined, { tabs: [newTab(mine.id)] });
    } finally {
      removeMono(mono.id);
    }
  }, 30_000);

  it("asks only idle owners to commit and counts only accepted sends", async () => {
    const mine = shell();
    const busy = shell();
    const idle = shell();
    const missing = shell();
    const action = await watchChats({ ...busy, busy: true }, idle, missing.id);
    await withWorkspace([mine, busy, idle, missing], async () => {
      const ids = [busy.id, idle.id, missing.id];
      expect(props().getChatsToAsk!(ids)).toEqual([idle.id]);
      action.mockResolvedValueOnce(false);
      expect(await props().onAskChatsToCommit!("merge", ids)).toBe(0);
      expect(action).toHaveBeenCalledExactlyOnceWith(idle.id, {
        name: "onCommitRequest", args: ["merge"],
      });
    });
  }, 30_000);

  it("waits for the actual commit request receipt even with an optimistic pane open", async () => {
    const idle = shell();
    const action = await watchChats(idle);
    action.mockResolvedValueOnce(false);
    const unregister = registerRemoteSessionActions(idle.id, {
      submit: () => true, saveDraft: vi.fn(), stop: vi.fn(), buildPlan: vi.fn(),
      compact: vi.fn(), approve: vi.fn(), answer: vi.fn(),
    });
    try {
      await withWorkspace([shell(), idle], async () => {
        expect(await props().onAskChatsToCommit!("rewind", [idle.id])).toBe(0);
        expect(action).toHaveBeenCalledTimes(1);
      });
    } finally {
      unregister();
    }
  }, 30_000);

  it("starts an automation in a new chat instead of changing the watched one", async () => {
    const other = shell();
    const action = await watchChats(other);
    const started = vi.fn();
    await withWorkspace([shell(), other], async () => {
      await act(async () => sidebar.mock.lastCall![0].onOpenAutomations!());
      await act(async () => {
        void automations.mock.lastCall![0].onLaunch({
          ...newAutomationDraft(other.cwd, other.harness, "new-model"),
          id: "auto", nextRunAt: 1, createdAt: 1, updatedAt: 1, workspaceMode: "current",
          prompt: "Go", reuseSession: true, lastSessionId: other.id,
        }, {
          id: "run", automationId: "auto", trigger: "manual", status: "running",
          scheduledFor: 1, createdAt: 1,
        });
      });
      const fresh = props().sessions.find((s) => s.automationId === "auto");
      expect(fresh?.id).not.toBe(other.id);
      expect(fresh?.model).toBe("new-model");
      expect(started).toHaveBeenCalledWith(expect.objectContaining({ sessionId: fresh!.id }));
      expect(action).not.toHaveBeenCalled();
    }, [], (cmd, args) => {
      if (cmd === "automation_run_update") {
        started(args);
      }
      return new Promise(() => {});
    });
  }, 30_000);

  it("checks CI repair against the owner and sends an idle owner only the request", async () => {
    const busy = shell();
    const idle = shell();
    const missing = shell();
    const settling = shell();
    const action = await watchChats({ ...busy, busy: true }, idle, missing.id, { ...settling, runtimeBusy: true });
    const request = {
      text: "Fix CI", prompt: "Fix tests",
      target: { repo: "a/b", number: 1, headOid: "sha", checks: [{ name: "tests", workflow: "CI", url: null }] },
    };
    await withWorkspace([shell(), busy, idle, missing, settling], async () => {
      await act(async () => sidebar.mock.lastCall![0].onOpenInbox!());
      const repair = inbox.mock.lastCall![0].onRepairChecks!;
      const item = { projectPath: busy.cwd } as InboxItem;
      await act(async () => {
        await expect(repair(item, request, busy.id)).rejects.toThrow("This chat is busy");
        await expect(repair(item, request, settling.id)).rejects.toThrow("This chat is busy");
        const copy = vi.spyOn(await import("../features/sessions/owner/viewedChat"), "ownersCopy")
          .mockResolvedValueOnce(undefined);
        try {
          await expect(repair(item, request, missing.id)).rejects.toThrow("This chat is busy");
        } finally {
          copy.mockRestore();
        }
        expect(action).not.toHaveBeenCalled();
        action.mockResolvedValueOnce(false);
        await expect(repair(item, request, idle.id)).rejects.toThrow("Could not start this fix");
      });
      expect(action).toHaveBeenCalledExactlyOnceWith(idle.id, {
        name: "onCiRepair", args: [idle.cwd, request],
      });
    });
  }, 30_000);

  it("refuses a GitHub link change and skips update cards on a watched chat", async () => {
    const link = { repo: "a/b", kind: "pr", number: 1, url: "https://github.com/a/b/pull/1" } as const;
    const other = {
      ...shell(), linkedWorkItem: link,
      linkedWorkItemUpdateCard: {
        ...link, updatedAt: 1, since: 0, status: "ready" as const, state: "open", title: "PR",
        counts: { comments: 0, reviews: 0, commits: 0 }, entries: [], truncated: false,
      },
    };
    await watchChats(other);
    const { message } = await import("@tauri-apps/plugin-dialog");
    const save = vi.spyOn(await import("../features/sessions/data/sessionStore"), "setSessionLinkedWorkItem");
    try {
      await withWorkspace([shell(), other], async () => {
        await act(async () => {
          sidebar.mock.lastCall![0].onSetSessionLinkedWorkItem!(other.id, undefined);
          props().onLinkedWorkItemUpdateCardDismiss!(other.id);
        });
        expect(message).toHaveBeenCalledWith(RUNS_IN_ANOTHER_WINDOW, { kind: "info" });
        expect(save).not.toHaveBeenCalled();
        expect(props().sessions.find((s) => s.id === other.id)).toMatchObject({
          linkedWorkItem: link, linkedWorkItemUpdateCard: other.linkedWorkItemUpdateCard,
        });
      });
    } finally {
      save.mockRestore();
    }
  }, 30_000);

  it("also refuses link changes for a chat open only in the other window", async () => {
    const other = shell();
    const elsewhere = vi.spyOn(await import("../features/sessions/owner/chatOwnershipTauri"), "runsInAnotherWindow")
      .mockImplementation(async (id) => id === other.id);
    const save = vi.spyOn(await import("../features/sessions/data/sessionStore"), "setSessionLinkedWorkItem");
    try {
      await withWorkspace([shell()], async () => {
        await act(async () => sidebar.mock.lastCall![0].onSetSessionLinkedWorkItem!(other.id, undefined));
        expect(elsewhere).toHaveBeenCalledWith(other.id);
        expect(save).not.toHaveBeenCalled();
      }, [{ ...other, createdAt: 1, updatedAt: 1 }]);
    } finally {
      elsewhere.mockRestore();
      save.mockRestore();
    }
  }, 30_000);

  it("refuses both reset and new chat before stopping a watched Mono", async () => {
    const mine = shell();
    const other = newSession("codex", "/mono");
    const mono = createMono();
    saveMonoSessionId(mono.id, other.id);
    const action = await watchChats(other);
    const reset = vi.spyOn(await import("../features/monos/model/monoWorkspace"), "resetMonoSession")
      .mockRejectedValue(new Error("Unexpected reset"));
    try {
      await withWorkspace([mine, other], async () => {
        await act(async () => { await props().onOpenMono!(mono.id); });
        const label = monoLook(mono).name + " settings";
        const settings = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        await act(async () => settings.click());
        const { onReset, onNewChat } = monoSettings.mock.lastCall![0];
        await expect(onReset!()).rejects.toThrow(RUNS_IN_ANOTHER_WINDOW);
        await expect(onNewChat!()).rejects.toThrow(RUNS_IN_ANOTHER_WINDOW);
        expect(reset).not.toHaveBeenCalled();
        expect(action).not.toHaveBeenCalled();
      }, [], undefined, { tabs: [newTab(mine.id)] });
    } finally {
      reset.mockRestore();
      removeMono(mono.id);
    }
  }, 10_000);

  it("rebases the project on disk and moves only the locally run chat in memory", async () => {
    const mine = shell();
    const other = shell();
    await watchChats(other);
    const rebase = vi.fn();
    const sync = vi.spyOn(await import("./model/submissionAcceptance"), "submitAfterProjectSync")
      .mockResolvedValue(false);
    try {
      await withWorkspace([mine, other], async () => {
        await act(async () => { props().onSubmit(mine.id, "Go", []); });
        await act(async () => sync.mock.lastCall![0].applyLocationChange(mine.cwd, "/moved"));
        expect(rebase).toHaveBeenCalledWith({ fromCwd: mine.cwd, toCwd: "/moved" });
        expect(props().sessions.map((s) => s.cwd)).toEqual(["/moved", other.cwd]);
      }, [], (cmd, args) => {
        if (cmd === "session_rebase_project") {
          return rebase(args);
        }
        return new Promise(() => {});
      });
    } finally {
      sync.mockRestore();
    }
  }, 30_000);
});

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

it("does not restart the chat after Stop during project resolution", async () => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one" }];
  const props = () => pane.mock.lastCall![0];
  let finish!: (value: { path: string; identity: string }) => void;
  const waiting = new Promise<{ path: string; identity: string }>((resolve) => { finish = resolve; });
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockImplementation(() => new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => { props().onSubmit(chat.id, "next", []); });
      await act(async () => { props().onStop(chat.id); });
      await act(async () => { finish({ path: chat.cwd, identity: "repo" }); });
      expect(harness).not.toHaveBeenCalled();
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return waiting;
      }
      if (cmd === "session_checkpoint_begin_turn" || cmd === "session_checkpoint_finish_turn") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    harness.mockRestore();
  }
}, 30_000);

it.each(["project check", "provider startup"])("keeps the memory note if Stop lands during the %s", async (phase) => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one" }];
  const note = { kind: "memory" as const, memoryBytes: 9 * 1024 ** 3, capBytes: 8 * 1024 ** 3 };
  chat.pendingRewindNotes = [note];
  const props = () => pane.mock.lastCall![0];
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  const wall = vi.spyOn(await import("../integrations/harness/core/projectWall"), "checkProjectWall")
    .mockReturnValue(phase === "project check" ? waiting : Promise.resolve());
  let provider: ReturnType<typeof vi.spyOn> | undefined;
  try {
    await withWorkspace([chat], async () => {
      provider = vi.spyOn(getHarness("claude")!, "sendTurn").mockReturnValue(waiting);
      await act(async () => { props().onSubmit(chat.id, "next", []); });
      expect(wall).toHaveBeenCalled();
      expect(provider).toHaveBeenCalledTimes(phase === "project check" ? 0 : 1);
      await act(async () => { props().onStop(chat.id); });
      await act(async () => { finish(); });
      expect(props().sessions.find((s) => s.id === chat.id)?.pendingRewindNotes)
        .toMatchObject([note]);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return { path: chat.cwd, identity: "repo" };
      }
      if (cmd === "session_checkpoint_begin_turn" || cmd === "session_checkpoint_finish_turn") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    finish();
    wall.mockRestore();
    provider?.mockRestore();
  }
}, 30_000);

it.each(["lookup", "send"])("recovers an edited message stopped during %s after the provider rewound it", async (phase) => {
  const chat = newSession("codex", "~");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one", providerTurnId: "t1" }];
  const props = () => pane.mock.lastCall![0];
  let finish!: (value: string) => void;
  const waiting = new Promise<string>((resolve) => { finish = resolve; });
  const provider = await import("../integrations/harness");
  const supports = vi.spyOn(provider, "canRewindHarnessLastTurn").mockReturnValue(true);
  const rewind = vi.spyOn(provider, "rewindHarnessLastTurn").mockResolvedValue({ submitted: false });
  const harness = vi.spyOn(provider, "sendHarnessTurn").mockImplementation(async () => { await waiting; });
  try {
    await withWorkspace([chat], async () => {
      await act(async () => { expect(props().onSubmit(chat.id, "/operator changed", [], { resendEdited: true })).toBe(true); });
      expect(rewind).toHaveBeenCalled();
      expect(harness).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
      await act(async () => { props().onStop(chat.id); });
      await act(async () => { finish("app"); });
      expect(props().sessions.find((s) => s.id === chat.id)?.blocks.some((block) => block.text === "changed"))
        .toBe(false);
      expect(props().sessions.find((s) => s.id === chat.id)?.blocks.some((block) => block.id === "first"))
        .toBe(false);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return { path: chat.cwd, identity: "repo" };
      }
      if (cmd === "app_cli_path") {
        return phase === "lookup" ? waiting : "app";
      }
      if (cmd === "session_checkpoint_begin_turn" || cmd === "session_checkpoint_finish_turn") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    finish("app");
    supports.mockRestore();
    rewind.mockRestore();
    harness.mockRestore();
  }
}, 30_000);

it.each(["files", "prompt", "dismiss"])("keeps the correct memory note after preparation (%s)", async (phase) => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one" }];
  const note = { kind: "memory" as const, memoryBytes: 9 * 1024 ** 3, capBytes: 8 * 1024 ** 3 };
  chat.pendingRewindNotes = [note];
  chat.codeRewind = { undoId: "latest", messageNumber: 1, files: 1 };
  const props = () => pane.mock.lastCall![0];
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  const prepare = phase === "files"
    ? vi.spyOn(await import("../features/sessions/model/attachments"), "prepareAttachments")
        .mockImplementationOnce(async (files) => { await waiting; return files; })
    : vi.spyOn(await import("../features/sessions/model/promptPreparation"), "preparePrompt")
        .mockImplementationOnce(async (text) => { await waiting; return text; });
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockImplementation(() => new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => {
        props().onSubmit(chat.id, "next", []);
      });
      expect(prepare).toHaveBeenCalled();
      if (phase === "dismiss") {
        await act(async () => { props().onDismissRewind!(chat.id); });
        await act(async () => { finish(); });
        expect(harness.mock.lastCall?.[0].text).toContain("Clupiler stopped this chat");
        expect(props().sessions.find((s) => s.id === chat.id)?.pendingRewindNotes).toBeUndefined();
        return;
      }
      await act(async () => { props().onStop(chat.id); });
      await act(async () => { finish(); });
      expect(harness).not.toHaveBeenCalled();
      expect(props().sessions.find((s) => s.id === chat.id)?.pendingRewindNotes).toEqual([note]);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return { path: chat.cwd, identity: "repo" };
      }
      if (cmd === "session_checkpoint_begin_turn" || cmd === "session_checkpoint_finish_turn") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    finish();
    prepare.mockRestore();
    harness.mockRestore();
  }
}, 30_000);

it("keeps a chat idle until its memory stop finishes before starting the next message", async () => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one" }];
  const props = () => pane.mock.lastCall![0];
  let finish!: () => void;
  const stopping = new Promise<void>((resolve) => { finish = resolve; });
  const pending = vi.spyOn(await import("../features/machineHealth/model/breakerLoop"), "pendingBreakerTrip")
    .mockReturnValueOnce(stopping);
  const file = { id: "f", name: "a.txt", kind: "file" as const, mimeType: "text/plain", size: 8 };
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockImplementation(() => new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => {
        props().onSubmit(chat.id, "next", [file]);
        props().onResumeQueue(chat.id);
      });
      const waiting = props().sessions.find((s) => s.id === chat.id)!;
      expect(waiting.busy).toBeFalsy();
      expect(waiting.queuedMessages?.[0]).toMatchObject({ text: "next", attachments: [file] });
      expect(harness).not.toHaveBeenCalled();
      await act(async () => { finish(); });
      expect(harness.mock.lastCall?.[0].text).toContain("next");
      expect(harness.mock.lastCall?.[0].attachments).toEqual([file]);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return { path: chat.cwd, identity: "repo" };
      }
      if (cmd === "session_checkpoint_begin_turn") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    finish();
    pending.mockRestore();
    harness.mockRestore();
  }
}, 30_000);

it.each(["repair", "sign-in"])("keeps the memory explanation through a %s turn", async (kind) => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one" }];
  const note = { kind: "memory" as const, memoryBytes: 9 * 1024 ** 3, capBytes: 8 * 1024 ** 3 };
  chat.pendingRewindNotes = [note];
  const props = () => pane.mock.lastCall![0];
  const catalog = vi.spyOn(await import("../features/orchestration/model/orchestrationCatalog"), "discoverOrchestrationSettings")
    .mockResolvedValue({ choices: [], maxWorkers: 2 });
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockImplementation(async ({ onEvent }) => {
      if (kind === "repair") {
        return new Promise<void>(() => {});
      }
      onEvent({ type: "message.delta", text: "Authentication required" });
      onEvent({ type: "message.completed" });
    });
  try {
    await withWorkspace([chat], async () => {
      const retry = { intent: "orchestrate" as const, orchestrationRetry: { response: "bad proposal" } };
      await act(async () => {
        props().onSubmit(chat.id, "next", [], kind === "repair" ? retry : undefined);
      });
      expect(harness.mock.lastCall?.[0].text).toContain("Clupiler stopped this chat");
      if (kind === "sign-in") {
        expect(props().sessions.find((s) => s.id === chat.id)?.pendingRewindNotes)
          .toEqual([{ ...note, maybeHeard: true }]);
      }
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return { path: chat.cwd, identity: "repo" };
      }
      if (cmd === "session_checkpoint_begin_turn" || cmd === "session_checkpoint_finish_turn") {
        return;
      }
      return new Promise(() => {});
    });
  } finally {
    catalog.mockRestore();
    harness.mockRestore();
  }
}, 30_000);

it("keeps a memory stop for the next ordinary prompt when an OMP command wakes the chat", async () => {
  const chat = newSession("omp", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "one" }];
  chat.pendingRewindNotes = [{ kind: "memory", memoryBytes: 9 * 1024 ** 3, capBytes: 8 * 1024 ** 3 }];
  const props = () => pane.mock.lastCall![0];
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockImplementation(() => new Promise(() => {}));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => props().onSubmit(chat.id, "/workflow run", []));
      expect(harness.mock.lastCall?.[0].text).toBe("/workflow run");
      expect(props().sessions.find((s) => s.id === chat.id)?.pendingRewindNotes).toEqual(chat.pendingRewindNotes);
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") {
        return { path: chat.cwd, identity: "repo" };
      }
      if (cmd === "session_checkpoint_begin_turn") {
        return;
      }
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

it("leaves a manual retry if the provider limits the automatic continue turn", async () => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  chat.blocks = [{ id: "first", role: "user", text: "Check this" }];
  chat.usageLimit = { resetsAt: Date.now() - 60_000, resumeAtReset: true, armedByDefault: true };
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockRejectedValue(new Error("Usage limit reached. Resets in 60s."));
  try {
    await withWorkspace([chat], async () => {
      await act(async () => {
        await vi.waitFor(() => expect(harness).toHaveBeenCalledOnce());
      });
      expect(harness.mock.calls[0][0].text).toContain(CONTINUE_PROMPT);
      const current = pane.mock.lastCall![0].sessions.find((s) => s.id === chat.id)!;
      expect(current.usageLimit).toStrictEqual({ resetsAt: expect.any(Number), resumeAtReset: false });
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "repo" };
      if (cmd === "session_checkpoint_begin_turn" || cmd === "harness_kill") return;
      return new Promise(() => {});
    });
  } finally {
    harness.mockRestore();
  }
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

it("restores learning and play tabs after settings and opens an unsent tutor draft in the course folder", async () => {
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
    for (const [open, active] of [["onOpenPlay", "playActive"], ["onOpenLearn", "learnActive"]] as const) {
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
    expect(props()).toMatchObject({ cwd: detail.cwd, learnActive: false, playActive: false, tab: "sessions" });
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

it.each(["draft", "attachment", "note", "inbox", "handoff"])("reopens the run's closed chat across projects without replacing an unsent %s", async (kind) => {
  const inset = loadInsetLayout();
  forceAllFeaturesOn(false);
  saveInsetLayout(true);
  runpodChip.mockClear();
  const props = () => sidebar.mock.lastCall![0];
  const first = newSession("codex", "/repo");
  if (kind === "draft") {
    setComposerDraft(first.id, "Keep typing");
  } else if (kind === "note") {
    first.noteCard = { id: "n", slug: "plan", title: "Plan", body: "Train a model" };
  } else if (kind === "inbox") {
    first.inboxCard = {
      provider: "github", kind: "issue", identifier: "#1", title: "Train", url: "",
      source: "me/repo", labels: [], prompt: "Train a model",
    };
  } else if (kind === "handoff") {
    first.handoffCard = { from: "claude", to: "codex", brief: "Train a model" };
  } else {
    setComposerAttachments(first.id, [{
      id: "file", name: "notes.txt", kind: "file", path: "/tmp/notes.txt", mimeType: "text/plain", size: 12,
    }]);
  }
  const other = newSession("codex", "/personal");
  other.blocks.push({ id: "u", role: "user", text: "Train my model" });
  try {
    await withWorkspace([first], async () => {
      expect(props().onOpenLearn).toBeUndefined();
      await vi.waitFor(() => expect(runpodChip).toHaveBeenCalled());
      await act(async () => props().onOpenSettings!());
      await act(async () => runpodChip.mock.lastCall![0].onOpenChat(other.id));
      expect(props()).toMatchObject({ settingsOpen: false, cwd: other.cwd, activeSessionId: other.id });
      expect(pane.mock.lastCall![0].sessions.some((chat) => chat.id === first.id)).toBe(true);
      expect(runpodProgress.mock.lastCall![0].footerHidden).toBe(false);
      await act(async () => runpodProgress.mock.lastCall![0].onOpenChat(first.id));
      expect(props()).toMatchObject({ cwd: first.cwd, activeSessionId: first.id });
    }, [], (cmd, args) => {
      if (cmd === "session_get" && (args as { sessionId: string }).sessionId === other.id) return other;
      return new Promise(() => {});
    });
  } finally {
    clearComposerDraft(first.id);
    forceAllFeaturesOn(true);
    saveInsetLayout(inset);
  }
}, 30_000);

it("queues one Runpod notice behind a busy chat, leaving closed tabs and the current draft alone", async () => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  const closed = newSession("claude", "/repo");
  const runtimes = await import("../features/sessions/runtime/appRuntimes");
  const { tellRunpodChats } = await import("../features/runpod/model/runpodNotices");
  const checkpoint = vi.spyOn(await import("../features/sessions/model/checkpoint"), "beginSessionTurn")
    .mockResolvedValue(undefined);
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockReturnValue(new Promise(() => {}));
  const told: [string, boolean][] = [];
  const run = { id: "r1", chat: chat.id, phase: "ready", told: false, quote: { setup: { model: "owner/Writer" } } } as RunpodRun;
  try {
    await withWorkspace([chat, closed], async () => {
      await act(async () => { void pane.mock.lastCall![0].onSubmit(chat.id, "first", []); });
      await vi.waitFor(() => expect(runtimes.runtimeFor(chat.id)?.snapshot().turn?.request.text).toBe("first"));
      setComposerDraft(chat.id, "Keep typing");
      const state = { runs: [run], past: [{ ...run, id: "r2", phase: "failed" as const, chat: closed.id }] };
      await act(async () => {
        tellRunpodChats(state);
        tellRunpodChats(state);
      });
      // Claimed once, and marked once the chat has it.
      expect(told).toEqual([["r1", false], ["r1", true]]);
      const runtime = runtimes.runtimeFor(chat.id)!.snapshot();
      expect(runtime.turn?.request.text).toBe("first");
      expect(runtime.pendingSteers).toHaveLength(0);
      expect(runtime.queue).toEqual([expect.objectContaining({
        id: "runpod-r1", text: expect.stringContaining("The GPU you asked for is ready: Writer"),
      })]);
      expect(getComposerDraft(chat.id)).toBe("Keep typing");
    }, [], (cmd, args) => {
      if (cmd === "runpod_told") {
        const { runId, done } = args as { runId: string; done: boolean };
        told.push([runId, done]);
        return true;
      }
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "repo" };
      return new Promise(() => {});
    }, { tabs: [newTab(chat.id)] });
  } finally {
    tellRunpodChats({ runs: [], past: [] });
    checkpoint.mockRestore();
    harness.mockRestore();
    clearComposerDraft(chat.id);
    void runtimes.disposeRuntime(chat.id, true);
  }
}, 30_000);

it("holds a Runpod notice while a chat waits to change agents, and sends it when that is undone", async () => {
  const chat = newSession("claude", "/repo");
  chat.workspaceMode = "current";
  const props = () => pane.mock.lastCall![0];
  const session = () => props().sessions.find((s) => s.id === chat.id)!;
  const runtimes = await import("../features/sessions/runtime/appRuntimes");
  const { tellRunpodChats } = await import("../features/runpod/model/runpodNotices");
  const checkpoint = vi.spyOn(await import("../features/sessions/model/checkpoint"), "beginSessionTurn")
    .mockResolvedValue(undefined);
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockReturnValue(new Promise(() => {}));
  const told: boolean[] = [];
  const run = { id: "r1", chat: chat.id, phase: "ready", told: false, quote: { setup: { model: "owner/Writer" } } } as RunpodRun;
  try {
    await withWorkspace([chat], async () => {
      await act(async () => { void props().onSubmit(chat.id, "first", []); });
      await vi.waitFor(() => expect(runtimes.runtimeFor(chat.id)?.snapshot().turn?.request.text).toBe("first"));
      const model = session().model;
      await act(async () => props().onModelChange(chat.id, "codex", "gpt-5.5"));
      expect(session().pendingSwitch).toBeTruthy();
      await act(async () => tellRunpodChats({ runs: [run], past: [] }));
      expect(told).toEqual([]);
      await act(async () => props().onModelChange(chat.id, "claude", model));
      expect(session().pendingSwitch).toBeUndefined();
      await vi.waitFor(() => expect(told).toEqual([false, true]));
    }, [], (cmd, args) => {
      if (cmd === "runpod_told") {
        told.push((args as { done: boolean }).done);
        return true;
      }
      if (cmd === "resolve_project_location") return { path: chat.cwd, identity: "repo" };
      return new Promise(() => {});
    });
  } finally {
    tellRunpodChats({ runs: [], past: [] });
    checkpoint.mockRestore();
    harness.mockRestore();
    void runtimes.disposeRuntime(chat.id, true);
  }
}, 30_000);

it("opens one unsent full-access Runpod chat in the chosen project per double click", async () => {
  const choice = {
    cwd: "/personal", harness: "codex" as const, model: "gpt-5.5", providerAccountId: "login",
    accountPick: { chip: "Auto", reason: "Usage left" },
  };
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockResolvedValue(choice);
  const launch = vi.spyOn(await import("./model/quickLaunchSession"), "acceptQuickLaunch");
  let now = Date.now();
  const time = vi.spyOn(Date, "now").mockImplementation(() => now);
  const props = () => sidebar.mock.lastCall![0];
  const sessions = () => pane.mock.lastCall![0].sessions;
  const previous = newSession("codex", "/client");
  try {
    await withWorkspace([previous], async () => {
      await act(async () => props().onOpenLearn!());
      await act(async () => { props().onOpenRunpod!(); props().onOpenRunpod!(); });
      expect(selector).toHaveBeenCalledTimes(1);
      expect(selector.mock.calls[0][0]).toEqual({ projectCwd: "/client", projects: expect.any(Array) });
      expect(launch).not.toHaveBeenCalled();
      expect(props()).toMatchObject({ cwd: choice.cwd, learnActive: false, tab: "sessions" });
      expect(lastProjectPath()).toBe(choice.cwd);
      const id = props().activeSessionId;
      expect(id).not.toBe(previous.id);
      const draft = sessions().find((session) => session.id === id);
      expect(draft).toMatchObject({
        ...choice, title: newSession(choice.harness).title, composerSeed: "/runpod ", blocks: [], runtimeMode: "full-access",
      });
      expect(draft?.busy).toBeFalsy();
      expect(document.querySelector('[data-title-tab-id="app-view:runpod"]')).toBeNull();
      now += 1_999;
      await act(async () => requestRunpodChat());
      expect(selector).toHaveBeenCalledTimes(1);
      now += 1;
      await act(async () => requestRunpodChat());
      expect(selector).toHaveBeenCalledTimes(2);
      expect(props().activeSessionId).not.toBe(id);
      expect(sessions().map((session) => session.id)).toEqual([previous.id, id, props().activeSessionId]);
    });
  } finally {
    selector.mockRestore();
    launch.mockRestore();
    time.mockRestore();
  }
}, 30_000);

it("keeps the Runpod draft and its permissions in its own project when opening a new project", async () => {
  const { setProjectFullAccess } = await import("../features/sessions/model/projectProviders");
  const destination = "/supervised-project";
  setProjectFullAccess(destination, false);
  const choice = { harness: "codex" as const, model: "gpt-5.5", cwd: "/personal", providerAccountId: "login" };
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockResolvedValue(choice);
  const props = () => sidebar.mock.lastCall![0];
  try {
    await withWorkspace([newSession("codex", choice.cwd)], async () => {
      await act(async () => requestRunpodChat());
      const id = props().activeSessionId;
      await act(async () => props().onSelectProject!(destination));
      const chats = pane.mock.lastCall![0].sessions;
      expect(chats.find((s) => s.id === id)).toMatchObject({
        ...choice, composerSeed: "/runpod ", runtimeMode: "full-access",
      });
      expect(chats.find((s) => s.id === props().activeSessionId)).toMatchObject({
        cwd: destination, runtimeMode: "supervised",
      });
    });
  } finally {
    setProjectFullAccess(destination, true);
    selector.mockRestore();
  }
}, 30_000);

it.each(["typed", "stashed", "multiple folders"])("keeps a restored Runpod draft in its own project (%s)", async (kind) => {
  const { collectWorkspaceSnapshot, hydrateWorkspaceSnapshot } =
    await import("../features/workspace/model/workspaceSnapshot");
  const { setProjectFullAccess } = await import("../features/sessions/model/projectProviders");
  const draft = {
    ...newSession("codex", "/personal", undefined, "full-access"),
    composerSeed: "/runpod ", providerAccountId: "login",
  };
  const tab = newTab(draft.id);
  const snapshot = collectWorkspaceSnapshot([tab], [draft], tab.id, draft.cwd, new Map());
  const restored = hydrateWorkspaceSnapshot(snapshot, new Map())!;
  expect(restored.sessions[0].composerSeed).toBeUndefined();
  const destination = "/supervised-project";
  setProjectFullAccess(destination, false);
  const folders = vi.spyOn(await import("../platform/tauri/fs"), "pickFolders")
    .mockResolvedValue([destination, draft.cwd]);
  if (kind === "stashed") setComposerStash(draft.id, "/runpod train a model");
  else setComposerDraft(draft.id, "/runpod train a model");
  try {
    await withWorkspace(restored.sessions, async () => {
      if (kind === "multiple folders") {
        await act(async () => sidebar.mock.lastCall![0].onOpenProject!());
        expect(sidebar.mock.lastCall![0].activeSessionId).toBe(draft.id);
      } else {
        await act(async () => sidebar.mock.lastCall![0].onSelectProject!(destination));
      }
      expect(pane.mock.lastCall![0].sessions).toHaveLength(2);
      expect(pane.mock.lastCall![0].sessions).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: draft.id, cwd: draft.cwd, providerAccountId: "login" }),
        expect.objectContaining({ cwd: destination, runtimeMode: "supervised" }),
      ]));
    });
  } finally {
    folders.mockRestore();
    setProjectFullAccess(destination, true);
    clearComposerDraft(draft.id);
  }
}, 30_000);

it("keeps a new draft focused when a slow Runpod chat finishes loading", async () => {
  const other = newSession("codex", "/another");
  other.blocks.push({ id: "u", role: "user", text: "Train a model" });
  let finish!: (session: Session) => void;
  const load = new Promise<Session>((resolve) => { finish = resolve; });
  const read = vi.fn(() => load);
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockResolvedValue({ harness: "codex", model: other.model, cwd: "/repo" });
  try {
    await withWorkspace([newSession("codex", "/repo")], async () => {
      await act(async () => runpodProgress.mock.lastCall![0].onOpenChat(other.id));
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      await act(async () => requestRunpodChat());
      const id = sidebar.mock.lastCall![0].activeSessionId;
      await act(async () => finish(other));
      await vi.waitFor(() => expect(pane.mock.lastCall![0].sessions.some((s) => s.id === other.id)).toBe(true));
      expect(sidebar.mock.lastCall![0]).toMatchObject({ cwd: "/repo", activeSessionId: id });
    }, [], (cmd, args) => {
      if (cmd === "session_get" && (args as { sessionId: string }).sessionId === other.id) return read();
      return new Promise(() => {});
    });
  } finally {
    selector.mockRestore();
  }
}, 30_000);

it.each(["a new request", "an existing chat", "another view", "the file picker", "the project picker"])("ignores an older Runpod selection after navigating to %s", async (destination) => {
  const choice = { harness: "codex" as const, model: "gpt-5.5", cwd: "/personal" };
  let finish!: (value: typeof choice) => void;
  const slow = new Promise<typeof choice>((resolve) => { finish = resolve; });
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockReturnValueOnce(slow).mockResolvedValueOnce(choice);
  const folders = vi.spyOn(await import("../platform/tauri/fs"), "pickFolders").mockResolvedValue(["/third"]);
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const first = newSession("codex", "/repo");
    const second = newSession("codex", "/another");
    await withWorkspace([first, second], async () => {
      await act(async () => requestRunpodChat());
      const props = () => sidebar.mock.lastCall![0];
      if (destination === "a new request") {
        time.mockReturnValue(now + 2_000);
        await act(async () => requestRunpodChat());
        expect(props().cwd).toBe(choice.cwd);
      } else if (destination === "an existing chat") {
        await act(async () => runpodProgress.mock.lastCall![0].onOpenChat(second.id));
        expect(props().activeSessionId).toBe(second.id);
      } else if (destination === "the file picker") {
        await act(async () => props().onGoToFile!());
      } else if (destination === "the project picker") {
        await act(async () => props().onOpenProject!());
        expect(props().cwd).toBe("/third");
      } else {
        await act(async () => props().onOpenLearn!());
        expect(props().learnActive).toBe(true);
      }
      const { cwd, activeSessionId, learnActive } = props();
      await act(async () => finish({ ...choice, cwd: "/older" }));
      expect(props()).toMatchObject({ cwd, activeSessionId, learnActive });
    });
  } finally {
    folders.mockRestore();
    selector.mockRestore();
    time.mockRestore();
  }
}, 30_000);

it.each([
  ["/runpod draw a wren", "draw a wren"],
  ["/runpod ", "I want to run something on a rented GPU. Ask me what."],
])("sends %s only after submission, keeping full access and the guide out of the bubble", async (typed, prompt) => {
  const choice = newSession("claude", "/runpod-test", undefined, "supervised");
  const { setProjectFullAccess } = await import("../features/sessions/model/projectProviders");
  setProjectFullAccess(choice.cwd, false);
  const checkpoint = vi.spyOn(await import("../features/sessions/model/checkpoint"), "beginSessionTurn")
    .mockResolvedValue(undefined);
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockResolvedValue({ cwd: choice.cwd, harness: choice.harness, model: choice.model });
  const harness = vi.spyOn(await import("../integrations/harness"), "sendHarnessTurn")
    .mockReturnValue(new Promise(() => {}));
  const runtimes = await import("../features/sessions/runtime/appRuntimes");
  let id: string | undefined;
  try {
    await withWorkspace([choice], async () => {
      await act(async () => requestRunpodChat());
      id = sidebar.mock.lastCall![0].activeSessionId!;
      expect(id).not.toBe(choice.id);
      expect(harness).not.toHaveBeenCalled();
      const props = () => pane.mock.lastCall![0];
      await act(async () => { void props().onSubmit(id!, typed, []); });
      await vi.waitFor(() => expect(harness).toHaveBeenCalled());
      const turn = harness.mock.lastCall![0];
      expect(turn).toMatchObject({ sessionId: id, runtimeMode: "full-access", appAccess: true });
      expect(turn.text).toContain(`</monocode_app>\n\n${RUNPOD_NOTE}`);
      expect(turn.text).toContain(prompt);
      const session = props().sessions.find((session) => session.id === id)!;
      expect(session.blocks.find((block) => block.role === "user")).toMatchObject({ text: prompt, monocode: true });
      expect(session.title).toBe(formatSessionTitle(choice.harness, prompt));
      expect(session.composerSeed).toBeUndefined();
    }, [], (cmd) => {
      if (cmd === "resolve_project_location") return { path: choice.cwd, identity: "repo" };
      if (cmd === "git_worktrees") return { worktrees: [] };
      if (cmd === "app_cli_path") return "/bin/monocode";
      return new Promise(() => {});
    });
  } finally {
    selector.mockRestore();
    checkpoint.mockRestore();
    setProjectFullAccess(choice.cwd, true);
    harness.mockRestore();
    if (id) void runtimes.disposeRuntime(id, true);
  }
}, 30_000);

it("reports a failed Runpod agent selection and leaves the current chat alone", async () => {
  const error = new Error("Setup unavailable");
  const selector = vi.spyOn(await import("../features/runpod/model/setupAgent"), "chooseRunpodSetupAgent")
    .mockRejectedValue(error);
  const dialog = vi.spyOn(await import("@tauri-apps/plugin-dialog"), "message").mockResolvedValue();
  const report = vi.spyOn(await import("../platform/errors/report"), "report").mockImplementation(() => {});
  const session = newSession("codex", "/repo");
  try {
    await withWorkspace([session], async () => {
      await act(async () => requestRunpodChat());
      expect(dialog).toHaveBeenCalledWith("Error: Setup unavailable", { title: "Could not start Runpod setup", kind: "error" });
      expect(report).toHaveBeenCalledWith(error, "runpod.setup-chat");
      expect(sidebar.mock.lastCall![0].activeSessionId).toBe(session.id);
    });
  } finally {
    selector.mockRestore();
    dialog.mockRestore();
    report.mockRestore();
  }
}, 30_000);
