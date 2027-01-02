import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import { IS_MAC } from "../../../platform/tauri/platform";
import { projectKey } from "../../../shared/lib/paths";
import { seenCliProjects } from "../../connections/model/cliProjects";
import { remoteRequest, useRemoteMachines } from "../../connections/model/connections";
import { LOCAL_ENGINE_MACHINE_ID } from "../../connections/model/localEngine";
import type { HostSessionSummary, UpdateSessionCommand } from "../../connections/model/protocol";
import { usePhoneChatUpdates } from "../../mobile/hooks/usePhoneChatUpdates";
import { NO_OWNER_COPY, phoneSnapshot } from "../../mobile/model/phoneChat";
import { isMonoSession } from "../../monos/model/mono";
import { setMuted, subscribeMuted } from "../../mute/model/mute";
import { powerSaving, subscribePower } from "../../power/model/powerMode";
import {
  loadArchivedProjects, loadPinnedProjects, normalizeProjectPath, sameProjectPath, subscribeProjectPathsChanged, type RecentProject,
} from "../../projects/model/recents";
import { flushSessionWrites, listSessionsByProject, peekSession, type SessionSummary } from "../../sessions/data/sessionStore";
import { sessionNeedsInput, type Session } from "../../sessions/model/session";
import type { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { viewsChat } from "../../sessions/owner/chatOwnership";
import { RUNS_IN_ANOTHER_WINDOW } from "../../sessions/owner/chatOwnershipTauri";
import { chatAsRun } from "../../sessions/owner/chatWrite";
import {
  listRuntimes, runtimeFor, subscribeRuntimeRegistry, usesSessionRuntime,
} from "../../sessions/runtime/appRuntimes";
import { subscribeTabGroupLabels, TAB_GROUP_LOGOS_CHANGED } from "../../workspace/model/tabGroups";
import { pickSessions, shareable, shareablePath, type HubChat } from "./phoneHub";
import { startPublisher, type PublishedChat, type QueueCommand, type QueueReceipt } from "./publisher";
import { readPhoneHubConfig, updateHubStatus, usePhoneHubConfig } from "./settings";
import type { ArchiveReceipt } from "./projectArchive";

type Workspace = {
  history: SessionSummary[];
  reportedSessions?: readonly Session[];
  runSourceRemoved?: (id: string, cwd: string) => boolean;
  recents: RecentProject[];
  loadedProjects: ReadonlySet<string>;
  dispatchQueue?: (session: Session, command: QueueCommand, paths?: PublishedChat["paths"], signal?: AbortSignal) => QueueReceipt;
  archiveProject?: (path: string) => ArchiveReceipt;
  updateSession?: (id: string, patch: UpdateSessionCommand["patch"], check?: () => void) => Promise<ArchiveReceipt>;
};

function lastMessageAt(session: Session) {
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.sentAt || block.startedAt) return block.sentAt ?? block.startedAt;
  }
}

// A job or report replaces the session object but has its own content key.
function sameExceptWork(before: Session, after: Session) {
  if (before === after) return true;
  if (before.jobs === after.jobs && before.modelRuns === after.modelRuns) return false;
  return (Object.keys({ ...before, ...after }) as (keyof Session)[]).every(key =>
    key === "jobs" || key === "modelRuns" || before[key] === after[key]);
}

// Deduplicate within one publication only. A symlink can be repointed while
// the app stays open. Check the current destination again before dispatch.
function pathCheck(clients: boolean, folders?: Map<string, string>) {
  const checks = new Map<string, Promise<boolean>>();
  let home: Promise<string> | undefined;
  async function canonical(path: string) {
    const original = path;
    // operator_path_canonical expects an OS path and doesn't expand a tilde.
    if (path.startsWith("~/")) {
      home ??= invoke<string>("home_dir");
      path = (await home) + path.slice(1);
    }
    // The native command echoes the input on failure. A successful macOS
    // canonicalize always removes the trailing /. even for an unaliased path.
    const directory = path + "/.";
    const resolved = await invoke<string>("operator_path_canonical", { path: directory });
    folders?.set(original, resolved);
    return resolved !== directory && shareablePath(resolved, clients);
  }
  function allowed(path: string) {
    if (!shareablePath(path, clients)) return false;
    let check = checks.get(path);
    if (!check) {
      check = canonical(path).catch(error => {
        console.warn("[phoneHub] Could not verify a project directory, skipping its chats", error);
        return false;
      });
      checks.set(path, check);
    }
    return check;
  }
  return async ({ cwd, worktreeCwd }: Pick<Session, "cwd" | "worktreeCwd">) =>
    await allowed(cwd) && (!worktreeCwd || await allowed(worktreeCwd));
}

/** An unchanged heartbeat must not restamp a transcript, even if the chat is open. */
function workspaceSource(store: SessionStateStore, workspace: () => Workspace, localEnvironment?: string) {
  const saved = new Map<string, SessionSummary[]>();
  let recovered = new Map<string, string>();
  let readVersion = 0;
  // A chat can move to a new worktree and unload before the hub accepts
  // that change. Recheck both the last observed and the published paths.
  const savedPaths = new Map<string, Pick<Session, "cwd" | "worktreeCwd">>();
  let published: ReadonlyMap<string, PublishedChat> = new Map();
  const live = new Map<string, { session: Session; updatedAt: number }>();
  let allowed = pathCheck(false);
  // With no paths this returns the native device name without running Git.
  const device = invoke<[string, unknown, unknown]>("sync_project_origins", { paths: [] })
    .then(([computer]) => computer ? "Mac · " + computer : "Mac")
    .catch(error => {
      console.warn("[phoneHub] Could not read the computer name", error);
      return "Mac";
    });

  function onPublished(chats: ReadonlyMap<string, PublishedChat>) {
    published = chats;
    for (const id of savedPaths.keys()) {
      if (!published.has(id)) savedPaths.delete(id);
    }
  }

  async function read(clients: boolean) {
    const version = ++readVersion;
    const { history, recents, loadedProjects, reportedSessions = [], runSourceRemoved } = workspace();
    // A synced archive can leave an open tab or a loaded history behind.
    const archived = new Set(loadArchivedProjects().map(item => projectKey(item.path)));
    const visible = (path: string) => !archived.has(projectKey(path)) && shareablePath(path, clients);
    const rail = [...recents.map(project => project.path), ...loadPinnedProjects()].filter(visible);
    const paths = new Set([...rail, ...store.snapshot().map(s => s.cwd).filter(visible)]);
    const missing = new Map(recovered);
    // The sidebar owns visited projects. Only read the missing lists, once.
    for (const [id, previous] of live) {
      if (!store.session(id)) {
        const { cwd, worktreeCwd } = previous.session;
        // The last run can end and its pane close between two publications.
        if (previous.session.modelRuns?.length) missing.set(id, normalizeProjectPath(cwd));
        savedPaths.set(id, { cwd, worktreeCwd });
        saved.delete(cwd);
        live.delete(id);
      }
    }
    for (const path of saved.keys()) {
      if (loadedProjects.has(path) || !paths.has(path)) saved.delete(path);
    }
    // A sidebar or cached project listing can predate a detached report
    // or a later archive in another window.
    const reports = reportedSessions.filter(s => !store.session(s.id) && !s.ephemeral && !s.inboxAsk && visible(s.cwd));
    const sidebarRows = new Map(history.map(row => [row.id, row]));
    for (const { id, cwd } of reports) missing.set(id, normalizeProjectPath(cwd));
    for (const [id, cwd] of missing) {
      if (!visible(cwd) || store.session(id) || runSourceRemoved?.(id, cwd)) missing.delete(id);
    }
    const local = new Map(saved);
    await Promise.all([...missing.keys()].map(id => flushSessionWrites(id)));
    const check = new Set([...paths].filter(path => !loadedProjects.has(path) && !local.has(path)));
    for (const cwd of missing.values()) check.add(cwd);
    const checked = new Map<string, SessionSummary[]>();
    const failed = new Set<string>();
    await Promise.all([...check].map(async cwd => {
      try {
        const rows = await listSessionsByProject(cwd);
        checked.set(cwd, rows);
        if (paths.has(cwd) && !loadedProjects.has(cwd)) {
          local.set(cwd, rows);
          if (version === readVersion) saved.set(cwd, rows);
        }
      } catch (error) {
        if (!loadedProjects.has(cwd)) failed.add(projectKey(cwd));
        console.warn("[phoneHub] Could not check project chats, retrying next publication", error);
      }
    }));
    const chats = new Map<string, HubChat>();
    for (const row of [...local.values()].flat().concat(history)) {
      if (!missing.has(row.id) && !runSourceRemoved?.(row.id, row.cwd)) chats.set(row.id, { row });
    }
    for (const [id, cwd] of missing) {
      const rows = checked.get(cwd);
      if (!rows) continue;
      const row = rows.find(item => item.id === id);
      const sidebar = sidebarRows.get(id);
      if (sidebar && (sidebar.archived || !sameProjectPath(sidebar.cwd, cwd))) {
        missing.delete(id);
        continue;
      }
      const available = row && !row.archived;
      if (available) chats.set(id, { row });
      // Keep the final read covered until the hub accepts the cleared work list.
      const agrees = available ? sidebar && sidebar.updatedAt >= row.updatedAt && sidebar.title === row.title &&
        sidebar.worktreeCwd === row.worktreeCwd && sidebar.pinned === row.pinned : !sidebar;
      if (agrees && !reports.some(report => report.id === id) && !published.get(id)?.contentKey.includes(":work:")) {
        missing.delete(id);
      }
    }
    // File requests also read the workspace and can finish out of order.
    if (version === readVersion) recovered = missing;
    for (const detached of reports) {
      const chat = chats.get(detached.id);
      if (chat && sameProjectPath(chat.row.cwd, detached.cwd)) chat.detached = detached;
    }
    const now = Date.now();
    const watched = new Set<string>();
    for (const openChat of store.snapshot()) {
      if (viewsChat(openChat.id)) {
        watched.add(openChat.id);
      }
      const session = phoneSnapshot(openChat);
      if (!session) {
        chats.delete(openChat.id);
        continue;
      }
      const { id, cwd, harness, model, runtimeMode, title } = session;
      const stored = chats.get(id)?.row;
      if (!stored && !session.busy && !session.modelRuns?.some(run => run.expiresAt > now) && !sessionNeedsInput(session) &&
        !session.blocks.some(block => block.role === "user")) continue;
      const previous = live.get(id);
      const timestamp = stored?.updatedAt ?? lastMessageAt(session) ?? now;
      // Text-only batches bypass the React shell and can precede disk writes.
      const updatedAt = previous && sameExceptWork(previous.session, session)
        ? Math.max(previous.updatedAt, stored?.updatedAt ?? 0)
        : previous || session.busy || sessionNeedsInput(session)
          ? Math.max(now, (previous?.updatedAt ?? 0) + 1)
          : timestamp;
      live.set(id, { session, updatedAt });
      const row = stored ?? { id, cwd, harness, model, runtimeMode, title, createdAt: timestamp, updatedAt };
      chats.set(id, {
        row: { ...row, updatedAt }, session,
        runtime: !viewsChat(id) && usesSessionRuntime(session, false) ? runtimeFor(id)?.snapshot() : undefined,
      });
    }
    const eligible = pickSessions([...chats.values()].filter(({ session, row }) =>
      visible(row.cwd) && !failed.has(projectKey(row.cwd)) &&
      (!session || (visible(session.cwd) && !failed.has(projectKey(session.cwd))))), now, clients);
    const folders = new Map<string, string>();
    allowed = pathCheck(clients, folders);
    const verified = await Promise.all(rail.map(cwd => allowed({ cwd })));
    async function verifiedChat({ row, session, detached }: HubChat, checkPath: typeof allowed, open: typeof allowed) {
      const source = session ?? savedPaths.get(row.id);
      const previous = published.get(row.id)?.paths;
      const sidebar = sidebarRows.get(row.id);
      const report = detached ?? reportedSessions.find(item => item.id === row.id);
      // The hub decides per phone from the folders it is sent. If those are open to every
      // phone, a private one that only another record names holds the chat back.
      const sent = session ? [session] : source ? [row, source] : [row];
      const sentOpen = clients && (await Promise.all(sent.map(open))).every(Boolean);
      const known = [row, source, report, sidebar].filter(item => item !== undefined);
      const checks = await Promise.all(known.map(sentOpen ? open : checkPath));
      return checks.every(Boolean) && (!previous || await checkPath(previous));
    }
    const open = pathCheck(false);
    const safe = await Promise.all(eligible.map(chat => verifiedChat(chat, allowed, open)));
    // Only the project list includes the archive flag. Check once per
    // detached project after all outgoing transcripts have loaded.
    async function withdrawn(outgoing: string[]) {
      const ids = new Set<string>();
      const detached = outgoing.filter(id => missing.has(id));
      await Promise.all([...new Set(detached.map(id => missing.get(id)!))].map(async cwd => {
        const rows = await listSessionsByProject(cwd).catch(() => []);
        for (const id of detached) {
          if (missing.get(id) !== cwd) continue;
          const row = rows.find(item => item.id === id);
          if (!row || row.archived || row.worktreeCwd !== chats.get(id)?.row.worktreeCwd) ids.add(id);
        }
      }));
      const fresh = pathCheck(clients);
      const freshOpen = pathCheck(false);
      await Promise.all(detached.map(async id => {
        if (!await verifiedChat(chats.get(id)!, fresh, freshOpen)) ids.add(id);
      }));
      const latest = workspace().history;
      const current = latest === history ? sidebarRows : new Map(latest.map(row => [row.id, row]));
      const hidden = new Set(loadArchivedProjects().map(item => projectKey(item.path)));
      for (const { row, session } of eligible) {
        // Loading a different transcript can take long enough for the
        // owner to move this one. Publish only the folders we checked.
        if (watched.has(row.id) || viewsChat(row.id)) {
          const open = store.session(row.id);
          const copy = open && viewsChat(row.id) && phoneSnapshot(open);
          if (!copy || !session || !watched.has(row.id) || copy.ephemeral || copy.inboxAsk || copy.cwd !== session.cwd ||
            copy.worktreeCwd !== session.worktreeCwd || !shareable(copy, clients)) {
            ids.add(row.id);
          }
        }
        if (hidden.has(projectKey(row.cwd)) || runSourceRemoved?.(row.id, row.cwd)) ids.add(row.id);
        if (latest === history) continue;
        const before = sidebarRows.get(row.id);
        const after = current.get(row.id);
        const original = before ?? row;
        if (after?.archived || (before && !after) || (after && (after.cwd !== original.cwd || after.worktreeCwd !== original.worktreeCwd))) {
          ids.add(row.id);
        }
      }
      return ids;
    }
    return {
      name: await device,
      withdrawn,
      chats: eligible.filter((_, index) => safe[index]),
      rail: rail.filter((_, index) => verified[index]),
      seen: localEnvironment ? (omitted: string[]) =>
        seenCliProjects(localEnvironment, new Set(omitted.flatMap(path => [path, folders.get(path) ?? path]))) : undefined,
    };
  }

  async function load(id: string, clients: boolean) {
    // Detach queues a final save before releasing the pane.
    await flushSessionWrites(id);
    const session = await peekSession(id);
    if (!session || session.id !== id) return null;
    savedPaths.set(id, { cwd: session.cwd, worktreeCwd: session.worktreeCwd });
    if (!shareable(session, clients) || !await allowed(session)) return null;
    const cwd = recovered.get(id);
    if (cwd && !sameProjectPath(cwd, session.cwd)) return null;
    return session;
  }

  function currentRuns(id: string) {
    const open = store.session(id) ?? workspace().reportedSessions?.find(s => s.id === id);
    return open && phoneSnapshot(open)?.modelRuns;
  }

  async function runtime(id: string, published: HostSessionSummary, clients: boolean) {
    const current = store.session(id);
    if (current && viewsChat(id)) {
      // The shell can predate a worktree. Authorize the folders the phone
      // saw, and require the owner to check them again on delivery.
      const { cwd, worktreeCwd } = published;
      if (!cwd) {
        return;
      }
      const paths = { cwd, worktreeCwd };
      const { dispatchQueue } = workspace();
      if (!dispatchQueue || !await pathCheck(clients)(paths)) {
        return;
      }
      const open = store.session(id);
      if (!open || !viewsChat(id) || workspace().history.some(row => row.id === id && row.archived)) {
        return;
      }
      const copy = phoneSnapshot(open);
      if (copy && (copy.cwd !== cwd || copy.worktreeCwd !== worktreeCwd || copy.ephemeral || copy.inboxAsk)) {
        return;
      }
      // Only the owner can check a turn id. An old runtime still here
      // belongs to a different turn, even if its number happens to match.
      return {
        dispatchQueue: (command: QueueCommand, signal?: AbortSignal) => dispatchQueue(open, command, paths, signal),
        watched: true,
      };
    }
    if (!current || !await pathCheck(clients)(current)) return undefined;
    const session = store.session(id);
    if (!session || viewsChat(id) || session.ephemeral || session.inboxAsk ||
      session.cwd !== current.cwd || session.worktreeCwd !== current.worktreeCwd ||
      session.cwd !== published.cwd || session.worktreeCwd !== published.worktreeCwd ||
      workspace().history.some(row => row.id === id && row.archived)) return undefined;
    // A Mono's queue is not a phone's to change: the window answers for it.
    const mono = isMonoSession(id);
    const { dispatchQueue } = workspace();
    const owner = runtimeFor(id);
    if (owner && !mono && usesSessionRuntime(session, false)) return owner;
    // Other harnesses, and a chat whose runtime has not started yet (the
    // window's own send creates it), use the window's composer and queue
    // after the same checks.
    if (dispatchQueue && !session.pendingSwitch && !session.worktreeRemoved && (mono || !runtimeFor(id))) {
      return { dispatchQueue: (command: QueueCommand) => dispatchQueue(session, command) };
    }
  }
  async function archive(cwd: string, clients: boolean, signal: AbortSignal, expired: () => boolean) {
    if (!await pathCheck(clients)({ cwd }) || signal.aborted) return;
    const watched = store.snapshot().filter(chat => viewsChat(chat.id) && sameProjectPath((phoneSnapshot(chat) ?? chat).cwd, cwd));
    if (watched.length) {
      const copies = await Promise.all(watched.map(chat => chatAsRun(chat.id, chat)));
      if (signal.aborted) {
        return;
      }
      if (copies.some(chat => !chat)) {
        return { accepted: false, error: NO_OWNER_COPY };
      }
    }
    if (expired()) return { accepted: false, error: "Archive request expired" };
    return workspace().archiveProject?.(cwd);
  }
  async function updateSession(
    { sessionId: id, patch }: UpdateSessionCommand, target: PublishedChat, clients: boolean,
    signal: AbortSignal, expired: () => boolean,
  ) {
    const open = store.session(id);
    const current = viewsChat(id) ? await chatAsRun(id, open) : open ?? await peekSession(id);
    if (!current && viewsChat(id)) {
      return { accepted: false, error: NO_OWNER_COPY };
    }
    if (!current || current.id !== id || !await pathCheck(clients)(current) || signal.aborted) return;
    const { paths } = target;
    const same = (chat: PublishedChat["paths"]) => chat.cwd === paths.cwd && chat.worktreeCwd === paths.worktreeCwd;
    if (!same(current)) return;
    const check = () => {
      if (signal.aborted || expired()) throw new Error("Chat request expired");
      const session = phoneSnapshot(store.session(id) ?? current);
      if (!session) {
        throw new Error(NO_OWNER_COPY);
      }
      // Pinning and muting change a flag kept beside the chat. Renaming or archiving
      // would change the chat itself, which its owner alone can do.
      if (viewsChat(id) && !("pinned" in patch) && !("muted" in patch)) {
        throw new Error(RUNS_IN_ANOTHER_WINDOW);
      }
      const latest = published.get(id);
      if (!latest || latest.summary.projectId !== target.summary.projectId || !same(latest.paths) ||
        !same(session) || session.ephemeral || session.inboxAsk ||
        workspace().history.some(row => row.id === id && row.archived) ||
        loadArchivedProjects().some(item => projectKey(item.path) === projectKey(session.cwd))) {
        throw new Error("Open it on the Mac");
      }
    };
    try {
      check();
      if ("muted" in patch) {
        await setMuted(id, patch.muted);
        saved.delete(current.cwd);
        return { accepted: true };
      }
      const result = await workspace().updateSession?.(id, patch, check);
      if (result?.accepted) saved.delete(current.cwd);
      return result;
    } catch (error) {
      return { accepted: false, error: error instanceof Error ? error.message : "Could not save the change on the Mac" };
    }
  }
  return { read, load, currentRuns, runtime, onPublished, archive, updateSession };
}

export function usePhoneHub(
  store: SessionStateStore,
  history: SessionSummary[],
  recents: RecentProject[],
  loadedProjects: ReadonlySet<string>,
  mainWindow: boolean,
  dispatchQueue?: Workspace["dispatchQueue"],
  archiveProject?: Workspace["archiveProject"],
  updateSession?: Workspace["updateSession"],
  onRuntimeQueueRemoved?: (messageId: string) => void,
  reportedSessions?: readonly Session[],
  runSourceRemoved?: Workspace["runSourceRemoved"],
) {
  const config = usePhoneHubConfig();
  const enabled = mainWindow && IS_MAC && config.enabled;
  const { machines, loaded } = useRemoteMachines(enabled);
  const machine = machines.find(machine => machine.id === config.machineId);
  const paired = loaded && !!machine;
  const localEnvironment = machine?.id === LOCAL_ENGINE_MACHINE_ID ? machine.environmentId : undefined;
  const workspace = useRef({ history, recents, loadedProjects, dispatchQueue, archiveProject, updateSession, reportedSessions, runSourceRemoved });
  const publisher = useRef<ReturnType<typeof startPublisher> | undefined>(undefined);
  usePhoneChatUpdates(enabled && paired ? store.snapshot() : [], () => publisher.current?.changed());
  useEffect(() => {
    workspace.current = { history, recents, loadedProjects, dispatchQueue, archiveProject, updateSession, reportedSessions, runSourceRemoved };
    publisher.current?.changed();
  }, [history, recents, loadedProjects, dispatchQueue, archiveProject, updateSession, reportedSessions, runSourceRemoved]);

  useEffect(() => {
    if (!enabled || !paired) return;
    const hub = startPublisher({
      machineId: config.machineId, nodeId: config.nodeId, request: remoteRequest,
      ...workspaceSource(store, () => workspace.current, localEnvironment),
      saving: powerSaving, status: updateHubStatus, onRuntimeQueueRemoved,
    });
    publisher.current = hub;
    const stopSessions = store.observe(hub.changed);
    const stopPower = subscribePower(hub.changed);
    const stopPaths = subscribeProjectPathsChanged(hub.changed);
    const stopMutes = subscribeMuted(hub.changed);
    const stopLabels = subscribeTabGroupLabels(hub.changed);
    window.addEventListener(TAB_GROUP_LOGOS_CHANGED, hub.changed);
    const watchRuntimes = () => [...listRuntimes().values()].map(runtime => runtime.subscribe(hub.changed));
    let watches = watchRuntimes();
    const stopRegistry = subscribeRuntimeRegistry(() => {
      for (const stop of watches) stop();
      watches = watchRuntimes();
      hub.changed();
    });
    return () => {
      publisher.current = undefined;
      // Turned off or moved: the old hub must forget these chats. A window
      // that only closes leaves them, to show as offline.
      const saved = readPhoneHubConfig();
      if (!saved.enabled || saved.machineId !== config.machineId) hub.retire();
      else hub.stop();
      stopSessions();
      stopPower();
      stopPaths();
      stopMutes();
      stopLabels();
      window.removeEventListener(TAB_GROUP_LOGOS_CHANGED, hub.changed);
      stopRegistry();
      for (const stop of watches) stop();
    };
  }, [store, enabled, paired, config.machineId, config.nodeId, localEnvironment, onRuntimeQueueRemoved]);
}
