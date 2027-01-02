import { isMuted } from "../../mute/model/mute";
import { projectKey, projectName } from "../../../shared/lib/paths";
import type {
  HostCommand, HostProject, HostSession, HostSessionSummary,
} from "../../connections/model/protocol";
import { isLocalProject } from "../../projects/model/recents";
import type { SessionSummary } from "../../sessions/data/sessionStore";
import { persistableAttachment } from "../../sessions/model/attachments";
import { queueEditError } from "../../sessions/model/messageQueue";
import { liveModelRuns } from "../../sessions/model/modelRuns";
import { sessionNeedsInput, type Attachment, type QueuedMessage, type Session } from "../../sessions/model/session";
import { BUSY_PHASES, type RuntimeCommand, type RuntimePhase } from "../../sessions/runtime/runtimeTypes";
import { portablePath } from "../../sync/model/projectKeys";
import { earlierBlocks } from "./earlier";
import { pendingApproval, RECENT_BLOCKS } from "./limits";
import { applyBackgroundSummary, runningWork } from "./running";

export type HubChat = {
  row: SessionSummary;
  session?: Session;
  /** Window-only run reports for a chat whose transcript is on disk. */
  detached?: Session;
  /** A saved transcript can preserve pending input, but can't establish live work. */
  saved?: boolean;
  runtime?: { revision: number; phase: RuntimePhase; turn?: { seq: number; origin?: string; startedAt?: number } };
};

export type HubEntry = {
  summary: HostSessionSummary;
  contentKey: string;
  content?: HostSession;
};

export type PublishedEntry = Pick<HubEntry, "summary" | "contentKey">;

/** `clients`: a phone of this computer may see its client projects. */
export function shareablePath(path: string, clients: boolean) {
  return clients ? isLocalProject(path) : portablePath(path);
}

export function shareable(chat: Pick<Session, "cwd" | "worktreeCwd">, clients = false) {
  return shareablePath(chat.cwd, clients) && (!chat.worktreeCwd || shareablePath(chat.worktreeCwd, clients));
}

export function pickSessions(chats: HubChat[], now: number, clients = false): HubChat[] {
  const cutoff = now - 14 * 86_400_000;
  const asking = new Set(chats.filter(chat => chat.session && sessionNeedsInput(chat.session)));
  return chats
    .filter(({ row, session }) =>
      !row.archived && (row.pinned || row.updatedAt >= cutoff) && shareable(row, clients) &&
      (!session || (shareable(session, clients) && !session.ephemeral && !session.inboxAsk)))
    .sort((a, b) => Number(asking.has(b)) - Number(asking.has(a)) || Number(!!b.row.pinned) - Number(!!a.row.pinned) ||
      b.row.updatedAt - a.row.updatedAt || a.row.id.localeCompare(b.row.id))
    .slice(0, 200);
}

// Queue edits replace the array and can precede a history or runtime update.
// Keep prompts and attachment bytes out of the key, including on heartbeats.
const versions = new WeakMap<object, number>();
let nextVersion = 0;
function version(value: object) {
  if (!versions.has(value)) versions.set(value, ++nextVersion);
  return versions.get(value);
}

function workFor({ session, runtime, saved, detached }: HubChat) {
  if (detached) return runningWork(detached, false, []);
  if (!session || saved) return;
  const open = runtime ? BUSY_PHASES.has(runtime.phase) : !!session.busy;
  const at = open && runtime?.turn?.origin ? runtime.turn.startedAt : undefined;
  const start = at == null ? undefined : session.blocks.findIndex(b => b.startedAt != null && b.startedAt >= at);
  return runningWork(session, open, session.jobs, start === -1 ? session.blocks.length : start);
}

function workVersion(chat: HubChat) {
  const live = chat.detached ?? chat.session;
  if (!live || !workFor(chat)) return;
  // A run can expire before the window prunes it, even while other jobs remain.
  const runs = liveModelRuns(live.modelRuns, Date.now());
  return [version(live), ...runs.map(version)].join(".");
}

function contentKey(chat: HubChat): string {
  const { row, runtime, session } = chat;
  let key = `${row.updatedAt}:${runtime?.revision ?? 0}`;
  const queue = session?.queuedMessages;
  if (queue?.length) key += `:${session?.queueStatus ?? ""}:${version(queue)}`;
  const work = workVersion(chat);
  if (work) key += `:work:${work}`;
  return key;
}

export function needsContent(chat: HubChat, previous: PublishedEntry | undefined, need: ReadonlySet<string>) {
  const { row, session, runtime } = chat;
  if (!previous || need.has(row.id)) return true;
  // History can lag a live chat and has no runtime revision. Only a newer
  // row or a project change should replace the hub's copy on unload.
  if (!session && !runtime) {
    return previous.contentKey.split(":work:")[1] !== workVersion(chat) ||
      row.updatedAt > previous.summary.updatedAt || row.cwd !== previous.summary.cwd;
  }
  return previous.contentKey !== contentKey(chat);
}

export function buildEntry(chat: HubChat, includeContent: boolean, previous?: PublishedEntry): HubEntry {
  const { row, session, runtime } = chat;
  const source = session ?? row;
  // A history row alone says nothing about the turn in the hub's cached blocks.
  const retained = session ? undefined : previous;
  const work = workFor(chat);
  const updatedAt = retained?.summary.updatedAt ?? row.updatedAt;
  const running = runtime ? BUSY_PHASES.has(runtime.phase) : !!session?.busy;
  const status = running ? "running" : runtime?.phase === "interrupted" ? "interrupted" : "idle";
  const runId = running && runtime?.turn ? `turn-${runtime.turn.seq}` : null;
  const meta: Omit<HostSession, "session"> = {
    projectId: encodeURIComponent(projectKey(source.cwd)),
    revision: updatedAt,
    status: retained?.summary.status ?? status,
    runId: retained ? retained.summary.runId ?? null : runId,
    createdAt: row.createdAt,
    updatedAt,
    pinned: row.pinned,
    muted: isMuted(row.id) || undefined,
    archived: row.archived,
  };
  const summary: HostSessionSummary = {
    ...meta,
    id: row.id,
    title: source.title,
    cwd: source.cwd,
    harness: source.harness,
    model: source.model,
    runtimeMode: source.runtimeMode,
    providerSessionId: source.providerSessionId ?? null,
    branch: source.branch,
    worktreeCwd: source.worktreeCwd,
    linkedWorkItem: source.linkedWorkItem,
    needsInput: session ? sessionNeedsInput(session) : retained?.summary.needsInput ?? false,
    draft: row.draft,
  };
  applyBackgroundSummary(summary, work);
  const entry: HubEntry = { summary, contentKey: retained?.contentKey ?? contentKey(chat) };
  if (includeContent && session) {
    const start = Math.max(0, session.blocks.length - RECENT_BLOCKS);
    const blocks = session.blocks
      .filter((block, index) => index >= start || pendingApproval(block))
      .map(block => block.attachments
        ? { ...block, attachments: block.attachments.map(persistableAttachment) }
        : block);
    const queuedMessages = session.queuedMessages?.map(message => ({
      ...message, attachments: message.attachments.map(persistableAttachment),
    }));
    const { jobs: _jobs, modelRuns: _runs, ...rest } = session;
    const earlier = earlierBlocks(session.blocks, blocks);
    entry.content = { ...meta, session: {
      ...rest, blocks, queuedMessages, ...(work && { running: work }), ...(earlier && { earlier }),
    } };
  }
  return entry;
}

export function projectsFor(entries: HubEntry[]): HostProject[] {
  const projects = new Map<string, HostProject>();
  for (const { summary: { projectId: id, cwd } } of entries) {
    if (cwd && !projects.has(id)) {
      projects.set(id, { id, cwd, name: projectName(cwd) });
    }
  }
  return [...projects.values()];
}

export function lookPaths(rail: string[], projects: HostProject[]) {
  const paths = new Map<string, string>();
  for (const cwd of rail) {
    const key = projectKey(cwd);
    if (!paths.has(key)) paths.set(key, cwd);
  }
  for (const { cwd } of projects) paths.set(projectKey(cwd), cwd);
  return [...paths.values()];
}

export function windowQueueError(
  command: Extract<RuntimeCommand, { type: "queue.remove" | "queue.edit" }>,
  queue: readonly QueuedMessage[] | undefined,
  editingId: string | undefined,
  sending: boolean,
): string | undefined {
  if (sending) return "This message is already being sent";
  const message = queue?.find(row => row.id === command.id);
  if (!message) return "This message was already sent or removed";
  if (editingId === command.id) return "This message is being edited on the Mac";
  if (command.type === "queue.edit") return queueEditError(message, command.text);
}

export function phoneCommand(command: HostCommand, files: Attachment[] = []): RuntimeCommand | undefined {
  switch (command.type) {
    case "sendQueued":
      // The phone calls this Send next for an agent that takes nothing mid-turn.
      return { type: "queue.sendNow", id: command.messageId, wait: true };
    case "moveQueued":
      return { type: "queue.move", id: command.messageId, index: "up" };
    case "removeQueued":
      return { type: "queue.remove", id: command.messageId };
    case "editQueued":
      return { type: "queue.edit", id: command.messageId, text: command.text };
    case "approve":
      // Codex converts allow/deny to accept/decline at the provider boundary.
      return { type: "approve", requestId: command.requestId, decision: command.decision };
    case "answer":
      return { type: "answer", requestId: command.requestId, reply: command.reply };
    case "cancel":
      return { type: "stop" };
    case "send":
      if ((!files.length && !command.text.trim()) || files.length !== (command.attachments?.length ?? 0) ||
          files.some((file, i) => file.id !== command.attachments?.[i].id || !file.path)) return undefined;
      return {
        type: "send",
        message: {
          id: `phone-${command.commandId}`, text: command.text,
          attachments: files, intent: command.intent ?? "default",
        },
      };
    default:
      return undefined;
  }
}
