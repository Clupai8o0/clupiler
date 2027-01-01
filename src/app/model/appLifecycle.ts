import { invoke } from "@tauri-apps/api/core";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { retryOnce } from "../../shared/lib/retryOnce";
import {
  bindHarnessSession,
  forgetHarnessSession,
  isLiveHarness,
} from "../../integrations/harness/core/registry";
import {
  hasInFlightSessions,
  inFlightRefs,
  isInFlightSession,
  markTurnInterrupted,
  quitWhileBusyMessage,
  updateWhileBusyMessage,
  wasTurnInterrupted,
  workspaceFromResumed,
  type ResumedWorkspace,
} from "../../features/sessions/model/inFlight";
import { leafIds, type WorkspaceTab } from "../../features/workspace/model/layout";
import { killPty } from "../../platform/tauri/pty";
import {
  projectTerminalFileIds,
  type DockSide,
  type ProjectTerminalDock,
} from "../../features/projects/model/projectTerminal";
import { canReplaceSessionTitle, sessionWorkCwd, type Session } from "../../features/sessions/model/session";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import { flushChatState } from "../../features/sessions/data/chatStateStore";
import { viewsChat } from "../../features/sessions/owner/chatOwnership";
import { claimOpenChats } from "../../features/sessions/owner/chatOwnershipTauri";
import { viewerShell } from "../../features/sessions/owner/viewedChat";
import {
  flushSessionWrites,
  getSession,
  listInFlightSessions,
  listSessionsByProject,
  loadWorkspaceSnapshot,
  replaceInFlightSessions,
  saveWorkspaceSnapshot,
  shouldPersistSession,
  upsertSession,
  type SessionSummary,
} from "../../features/sessions/data/sessionStore";
import {
  collectWorkspaceSnapshot,
  hydrateWorkspaceSnapshot,
  parseWorkspaceSnapshot,
} from "../../features/workspace/model/workspaceSnapshot";
import { loadWindowTransfer } from "./windowTransferBootstrap";
import type { WindowTransferPayload } from "./windowTransfer";
import { lastProjectPath, normalizeProjectPath, sameProjectPath } from "../../features/projects/model/recents";
import type { ProjectReturnMemory } from "../../features/projects/model/projectReturn";

export type { ResumedWorkspace };
export { hasInFlightSessions };

export type BootWorkspace = {
  windowTransfer: WindowTransferPayload | null;
  resumed: ResumedWorkspace | null;
  /** Sidebar rows listed before first paint, so the rail is not empty. */
  history: SessionSummary[];
  historyCwd: string | null;
};

let resumedPromise: Promise<ResumedWorkspace | null> | null = null;
let bootPromise: Promise<BootWorkspace> | null = null;
let quitting = false;
let quitSaving = false;
let quitDialogOpen = false;
let bootingResumed: ResumedWorkspace | null = null;
let liveWorkspace: {
  sessions: () => Session[];
  tabs: () => WorkspaceTab[];
  activeTabId: () => string;
  projectCwd: () => string;
  projectTerminals: () => ProjectTerminalDock[];
  projectReturnMemory: () => ProjectReturnMemory;
  lastDockSide: () => DockSide | null;
  keepTab?: (tab: WorkspaceTab) => boolean;
  /** Chats with no pane that still own a running outside model. */
  closedRuns?: () => Session[];
  flush: () => void;
} | null = null;

export function isAppQuitting(): boolean {
  return quitting;
}

/**
 * The quit is writing its final copy of every chat, with its notes. Any other
 * save from here on would put back a copy without them.
 */
export function isQuitSaving(): boolean {
  return quitSaving;
}

export function setQuitWorkspace(
  sessions: () => Session[],
  tabs: () => WorkspaceTab[],
  activeTabId: () => string,
  projectCwd: () => string,
  projectTerminals: () => ProjectTerminalDock[],
  projectReturnMemory: () => ProjectReturnMemory,
  flush: () => void,
  lastDockSide: () => DockSide | null = () => null,
  keepTab?: (tab: WorkspaceTab) => boolean,
  closedRuns?: () => Session[],
): () => void {
  liveWorkspace = {
    sessions,
    tabs,
    activeTabId,
    projectCwd,
    projectTerminals,
    projectReturnMemory,
    lastDockSide,
    keepTab,
    closedRuns,
    flush,
  };
  bootingResumed = null;
  return () => {
    if (liveWorkspace?.sessions === sessions) liveWorkspace = null;
  };
}

function closedChatsAtWork(workspace: NonNullable<typeof liveWorkspace>) {
  const open = new Set(workspace.sessions().map((session) => session.id));
  return (workspace.closedRuns?.() ?? []).filter(
    (session) => !open.has(session.id) && isInFlightSession(session),
  );
}

/**
 * Open chats, plus closed ones still at work with their saved transcript. A
 * failed read rejects, so the caller calls the quit off like a failed write.
 */
async function sessionsToSave(
  workspace: NonNullable<typeof liveWorkspace>,
): Promise<Session[]> {
  for (;;) {
    const ids = closedChatsAtWork(workspace).map(({ id }) => id);
    // A chat that just closed may still be writing its last messages.
    if (ids.length > 0) await flushSessionWrites();
    const saved = new Map(
      await Promise.all(ids.map(async (id) => [id, await getSession(id)] as const)),
    );
    // Look again: a chat may have closed, reopened or finished meanwhile.
    const closed = closedChatsAtWork(workspace);
    if (closed.some(({ id }) => !saved.has(id))) continue;
    return [
      ...workspace.sessions(),
      ...closed.flatMap(({ id, modelRuns }) => {
        // Nothing saved means nothing to reopen (a deleted chat, an Inbox Ask):
        // blocking the quit for it would only trap the user in the app.
        const session = saved.get(id);
        return session ? [{ ...session, modelRuns }] : [];
      }),
    ];
  }
}

/**
 * Persist this window for a quit the coordinator has already confirmed.
 * Exiting is `confirm_quit`'s job, once every window has reported ready.
 */
export async function handleQuitRequested(): Promise<boolean> {
  if (liveWorkspace) {
    liveWorkspace.flush();
    quitting = true;
    try {
      const sessions = await sessionsToSave(liveWorkspace);
      // Another window called the quit off during the reads.
      if (!quitting) return false;
      quitSaving = true;
      await persistQuitState(
        sessions,
        liveWorkspace.tabs(),
        liveWorkspace.activeTabId(),
        liveWorkspace.projectCwd(),
        liveWorkspace.projectReturnMemory(),
        "quit",
        liveWorkspace.projectTerminals(),
        liveWorkspace.lastDockSide() ?? undefined,
        liveWorkspace.keepTab,
      );
      return true;
    } catch {
      abortQuit();
      return false;
    }
  }
  const { resumed } = await loadBootWorkspace();
  const pending = resumed ?? bootingResumed;
  quitting = true;
  if (!pending) return true;
  try {
    await persistBootingResume(pending);
    return true;
  } catch {
    quitting = false;
    return false;
  }
}

/** Each window counts its own live turns; Rust sums them into one decision. */
export async function reportQuitPoll(id: number): Promise<void> {
  let inFlight = 0;
  if (liveWorkspace) {
    liveWorkspace.flush();
    // Every running turn, not just the resumable ones `inFlightRefs` keeps:
    // an Inbox Ask still counts as work nobody agreed to throw away.
    inFlight =
      liveWorkspace.sessions().filter(isInFlightSession).length +
      closedChatsAtWork(liveWorkspace).length;
  }
  await invoke("quit_poll_reply", { id, inFlight }).catch(() => undefined);
}

/** The one quit dialog, shown by whichever window the coordinator picked. */
export async function askQuitConfirmation(
  id: number,
  inFlight: number,
  restart = false,
): Promise<void> {
  let confirmed = false;
  if (!quitDialogOpen) {
    quitDialogOpen = true;
    try {
      const question = restart ? updateWhileBusyMessage(inFlight) : quitWhileBusyMessage(inFlight);
      confirmed = await ask(question, {
        title: "Clupiler",
        kind: "warning",
        okLabel: restart ? "Update and restart" : "Quit",
      });
    } catch {
      confirmed = false;
    } finally {
      quitDialogOpen = false;
    }
  }
  await invoke("quit_decision", { id, confirmed }).catch(() => undefined);
  if (restart && !confirmed) {
    await message("The update is installed. It starts the next time you quit and reopen Clupiler.", {
      title: "Clupiler",
    });
  }
}

export async function commitQuit(id: number): Promise<void> {
  const persisted = await handleQuitRequested();
  await invoke("quit_ready", { id, persisted }).catch(() => undefined);
}

/**
 * A quit that stopped part-way because another window could not save. This
 * window is staying open, so it must go back to persisting on unload.
 */
export function abortQuit(): void {
  quitting = false;
  quitSaving = false;
}

/** Confirm and stop this window's work without terminating other windows. */
export async function closeBusyWindow(): Promise<void> {
  const workspace = liveWorkspace;
  if (!workspace || quitDialogOpen) return;
  quitDialogOpen = true;
  try {
    workspace.flush();
    if (
      inFlightRefs(workspace.sessions(), workspace.tabs()).length > 0 ||
      closedChatsAtWork(workspace).length > 0
    ) {
      const ok = await ask(
        "Close this window and stop its running chats? Other windows will stay open.",
        { title: "Clupiler", kind: "warning", okLabel: "Close window" },
      );
      if (!ok) return;
    }
    // Read everything after the answer: work may have finished meanwhile.
    workspace.flush();
    quitting = true;
    try {
      const sessions = await sessionsToSave(workspace);
      const tabs = workspace.tabs();
      const projectTerminals = workspace.projectTerminals();
      quitSaving = true;
      await persistQuitState(
        sessions,
        tabs,
        workspace.activeTabId(),
        workspace.projectCwd(),
        workspace.projectReturnMemory(),
        "quit",
        projectTerminals,
        workspace.lastDockSide() ?? undefined,
      );
      await reapWindowRuntime(sessions, tabs, projectTerminals);
      await closeCurrentWindow();
    } catch {
      abortQuit();
    }
  } finally {
    quitDialogOpen = false;
  }
}

export function loadResumedWorkspace(): Promise<ResumedWorkspace | null> {
  if (!resumedPromise) resumedPromise = loadResumedWorkspaceOnce();
  return resumedPromise;
}

/** Transfer and restore run once; callers share the same promise. */
export function loadBootWorkspace(): Promise<BootWorkspace> {
  if (!bootPromise) {
    bootPromise = (async () => {
      const hintedCwd = lastProjectPath();
      const historyHint = listProjectHistory(hintedCwd);
      const windowTransfer = await loadWindowTransfer();
      if (windowTransfer) {
        const listed = await historyForCwd(
          windowTransfer.projectCwd,
          hintedCwd,
          historyHint,
        );
        return {
          windowTransfer,
          resumed: null,
          history: listed?.rows ?? [],
          historyCwd: listed?.cwd ?? null,
        };
      }
      const [resumed, hinted] = await Promise.all([
        loadResumedWorkspace(),
        historyHint,
      ]);
      const listed = await historyForCwd(
        resumed?.projectCwd ?? hintedCwd,
        hintedCwd,
        Promise.resolve(hinted),
      );
      return {
        windowTransfer: null,
        resumed,
        history: listed?.rows ?? [],
        historyCwd: listed?.cwd ?? null,
      };
    })();
  }
  return bootPromise;
}

async function listProjectHistory(
  cwd: string | null | undefined,
): Promise<{ cwd: string; rows: SessionSummary[] } | null> {
  if (!cwd || cwd === "~") return null;
  try {
    const rows = await listSessionsByProject(cwd);
    return { cwd: normalizeProjectPath(cwd), rows };
  } catch {
    return null;
  }
}

async function historyForCwd(
  cwd: string | null | undefined,
  hintedCwd: string | null | undefined,
  hinted: Promise<{ cwd: string; rows: SessionSummary[] } | null>,
): Promise<{ cwd: string; rows: SessionSummary[] } | null> {
  if (!cwd || cwd === "~") return null;
  if (hintedCwd && sameProjectPath(cwd, hintedCwd)) return hinted;
  return listProjectHistory(cwd);
}

async function loadResumedWorkspaceOnce(): Promise<ResumedWorkspace | null> {
  const [snapshotRaw, refs] = await Promise.all([
    loadWorkspaceSnapshot().catch(() => null),
    listInFlightSessions().catch(() => []),
  ]);
  const snapshot = parseWorkspaceSnapshot(snapshotRaw);

  const ids = new Set<string>();
  if (snapshot) {
    for (const stub of snapshot.sessions) ids.add(stub.id);
    for (const tab of snapshot.tabs) {
      for (const id of leafIds(tab.layout)) ids.add(id);
    }
  }
  for (const ref of refs) ids.add(ref.sessionId);

  // Another window may already run some of these chats. This one then only
  // shows them: their turns were not cut off, and nothing here repairs,
  // saves or continues them. Asked before anything is read, so a read
  // cannot write a repair over the other window's chat.
  // The page has just loaded: what it held before a reload and does not open
  // again is let go, so no chat stays held by a window that no longer has it.
  const viewed = await claimOpenChats([...ids], true).catch(() => new Set<string>());
  // A turn another window ran when the list was read may have ended, and
  // its chat been let go, before this window claimed it. That turn was not
  // cut off: only what is still listed now that the chat is this window's
  // counts. A list that cannot be read again leaves the first one standing.
  const still = refs.length
    ? new Set((await listInFlightSessions().catch(() => refs)).map((ref) => ref.sessionId))
    : new Set<string>();
  const ownRefs = refs.filter((ref) => !viewed.has(ref.sessionId) && still.has(ref.sessionId));
  const interrupted = new Set(ownRefs.map((ref) => ref.sessionId));

  const loaded = new Map<string, Session>();
  await Promise.all(
    [...ids].map(async (id) => {
      const record = await getSession(id).catch(() => null);
      if (record) loaded.set(id, viewed.has(id) ? viewerShell(record) : record);
    }),
  );

  let workspace = snapshot
    ? hydrateWorkspaceSnapshot(snapshot, loaded, interrupted)
    : null;
  // The move-in dialog can autosave the first launch's empty home tab.
  // Let the imported recents supply both the initial tab and its history.
  if (
    workspace?.projectCwd === "~" && lastProjectPath() &&
    !refs.length && !loaded.size && !workspace.projectTerminals?.length &&
    workspace.tabs.length === 1 && workspace.sessions.length === 1
  ) {
    const [tab] = workspace.tabs;
    const [session] = workspace.sessions;
    if (
      tab.layout.type === "leaf" && tab.layout.id === session.id &&
      !tab.editorPanes.length && !tab.terminalPanes.length &&
      !session.providerSessionId && !session.providerAccountId &&
      !session.worktreeCwd && !session.worktreeRemoved && !session.branch &&
      canReplaceSessionTitle(session.title, session.harness, "")
    ) workspace = null;
  }
  if (!workspace && ownRefs.length > 0) {
    const sessions: Session[] = [];
    for (const ref of ownRefs) {
      const record = loaded.get(ref.sessionId);
      if (!record) continue;
      sessions.push(markTurnInterrupted(record));
    }
    workspace = workspaceFromResumed(sessions);
  }

  bootingResumed = workspace;
  if (workspace) {
    await Promise.all(
      workspace.sessions
        // Idle transcripts already came from disk. Rewriting every open chat
        // here serialized/indexed the entire workspace before first paint.
        .filter(
          (session) => interrupted.has(session.id) && shouldPersistSession(session),
        )
        .map((session) => upsertSession(session).catch(() => null)),
    );
  }
  return workspace;
}

export function bindResumedSessions(sessions: Session[]): void {
  for (const session of sessions) {
    if (
      session.worktreeRemoved ||
      !session.providerSessionId ||
      !isLiveHarness(session.harness) ||
      // The window that runs the chat holds its agent.
      viewsChat(session.id)
    )
      continue;
    bindHarnessSession(
      session.harness,
      session.id,
      session.providerSessionId,
      sessionWorkCwd(session),
      session.providerAccountId,
      session.blocks,
    );
  }
}

export async function hideCurrentWindow(): Promise<void> {
  await invoke("hide_window");
}

export async function closeCurrentWindow(): Promise<void> {
  await invoke("destroy_window");
}

export async function confirmReload(
  hasUnsavedFiles: boolean,
): Promise<boolean> {
  if (!hasUnsavedFiles) return true;
  return ask("Reload Clupiler and discard unsaved changes?", {
    title: "Clupiler",
    kind: "warning",
    okLabel: "Reload",
  });
}

export async function persistLiveTranscripts(
  sessions: Session[],
): Promise<void> {
  await Promise.all(
    sessions
      .filter(shouldPersistSession)
      .map((session) => upsertSession(session).catch(() => null)),
  );
}

export async function persistQuitState(
  sessions: Session[],
  tabs: WorkspaceTab[],
  activeTabId: string,
  projectCwd: string,
  memory: ProjectReturnMemory,
  mode: "quit" | "unload" = "quit",
  projectTerminals: ProjectTerminalDock[] = [],
  lastDockSide?: DockSide,
  keepTab?: (tab: WorkspaceTab) => boolean,
): Promise<void> {
  const refs = inFlightRefs(sessions, tabs);
  const interrupted = new Set(refs.map((ref) => ref.sessionId));
  // A quit ends the process, so a swallowed write is work that never comes
  // back: let it reject and let the caller call the quit off. An unload is a
  // reload, where best effort is enough and failing loudly helps nobody.
  const write = <T,>(pending: Promise<T>): Promise<T | null> =>
    mode === "quit" ? pending : pending.catch(() => null);
  // Typed text and runtime state go out beside the rest, not after it: a
  // failed chat save must not leave them unwritten, and a failed one of
  // theirs counts like any other.
  const chatState = flushChatState();
  chatState.catch(() => undefined);

  await Promise.all(
    sessions.map(async (session) => {
      if (!shouldPersistSession(session)) return;
      const payload = interrupted.has(session.id)
        ? markTurnInterrupted(session)
        : session;
      await write(upsertSession(payload));
    }),
  );
  await write(
    saveWorkspaceSnapshot(
      collectWorkspaceSnapshot(
        tabs,
        sessions,
        activeTabId,
        projectCwd,
        memory,
        projectTerminals,
        lastDockSide,
        keepTab,
      ),
    ),
  );
  // Vite/webview reload must not wipe a restored snapshot: those chats are idle
  // in this process until Continue runs.
  if (mode === "quit" || refs.length > 0) {
    await write(replaceInFlightSessions(refs));
  }
  await write(chatState);
  // The saves above take time: a turn that ended or a word typed meanwhile
  // is written too before the process goes.
  await write(flushChatState());
}

async function persistBootingResume(workspace: ResumedWorkspace): Promise<void> {
  const snapshot = collectWorkspaceSnapshot(
    workspace.tabs,
    workspace.sessions,
    workspace.activeTabId,
    workspace.projectCwd,
    workspace.projectReturnMemory ?? new Map(),
    workspace.projectTerminals ?? [],
    workspace.lastDockSide,
  );
  const refs = workspace.sessions
    .filter(wasTurnInterrupted)
    .map((session) => ({
      sessionId: session.id,
      cwd: session.cwd,
    }));
  // Every save is tried, twice if need be, before the quit is refused: the
  // app may be closed anyway, and then each save that worked is work kept.
  // Same order as before: the chats, then the tabs that point at them.
  const saves: PromiseSettledResult<unknown>[] = await Promise.allSettled(
    workspace.sessions
      .filter(shouldPersistSession)
      .map((session) => retryOnce(() => upsertSession(session))),
  );
  saves.push(...(await Promise.allSettled([retryOnce(() => saveWorkspaceSnapshot(snapshot))])));
  saves.push(...(await Promise.allSettled([retryOnce(() => replaceInFlightSessions(refs))])));
  const failed = saves.find((save) => save.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
}

/** App-wide children belong to the native quit handler, never a window unload. */
export async function reapWindowRuntime(
  sessions: Session[],
  tabs: WorkspaceTab[],
  projectTerminals: ProjectTerminalDock[] = [],
): Promise<void> {
  await Promise.all(
    sessions.map((session) =>
      Promise.all(
        sessionChildHarnesses(session).map((harness) =>
          forgetHarnessSession(harness, session.id),
        ),
      ),
    ),
  );
  await Promise.all(
    [...terminalFileIds(tabs), ...projectTerminalFileIds(projectTerminals)].map(
      (id) => killPty(id),
    ),
  );
}

function terminalFileIds(tabs: WorkspaceTab[]): string[] {
  const ids: string[] = [];
  for (const tab of tabs) {
    for (const pane of [...tab.editorPanes, ...(tab.terminalPanes ?? [])]) {
      for (const file of pane.files) {
        if (file.terminal) ids.push(file.id);
      }
    }
  }
  return ids;
}
