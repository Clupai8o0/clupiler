import { projectKey, projectName } from "../../../shared/lib/paths";
import type {
  HostCommand, HostProject, HostSession, HostSessionSummary,
} from "../../connections/model/protocol";
import { isLocalProject } from "../../projects/model/recents";
import type { SessionSummary } from "../../sessions/data/sessionStore";
import { persistableAttachment } from "../../sessions/model/attachments";
import { sessionNeedsInput, type Attachment, type Session } from "../../sessions/model/session";
import { BUSY_PHASES, type RuntimeCommand, type RuntimePhase } from "../../sessions/runtime/runtimeTypes";
import { portablePath } from "../../sync/model/projectKeys";
import { pendingApproval, RECENT_BLOCKS } from "./limits";

export type HubChat = {
  row: SessionSummary;
  session?: Session;
  runtime?: { revision: number; phase: RuntimePhase; turn?: { seq: number } };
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
  return chats
    .filter(({ row, session }) =>
      !row.archived && row.updatedAt >= cutoff && shareable(row, clients) &&
      (!session || (shareable(session, clients) && !session.ephemeral && !session.inboxAsk)))
    .sort((a, b) => b.row.updatedAt - a.row.updatedAt || a.row.id.localeCompare(b.row.id))
    .slice(0, 200);
}

// Queue edits replace the array and can precede a history or runtime update.
// Keep prompts and attachment bytes out of the key, including on heartbeats.
const queueVersions = new WeakMap<NonNullable<Session["queuedMessages"]>, number>();
let nextQueueVersion = 0;
function contentKey({ row, runtime, session }: HubChat): string {
  const key = `${row.updatedAt}:${runtime?.revision ?? 0}`;
  const queue = session?.queuedMessages;
  if (!queue?.length) return key;
  if (!queueVersions.has(queue)) queueVersions.set(queue, ++nextQueueVersion);
  return `${key}:${session?.queueStatus ?? ""}:${queueVersions.get(queue)}`;
}

export function needsContent(chat: HubChat, previous: PublishedEntry | undefined, need: ReadonlySet<string>) {
  const { row, session, runtime } = chat;
  if (!previous || need.has(row.id)) return true;
  // History can lag a live chat and has no runtime revision. Only a newer
  // row or a project change should replace the hub's copy on unload.
  if (!session && !runtime) {
    return row.updatedAt > previous.summary.updatedAt || row.cwd !== previous.summary.cwd;
  }
  return previous.contentKey !== contentKey(chat);
}

export function buildEntry(chat: HubChat, includeContent: boolean, previous?: PublishedEntry): HubEntry {
  const { row, session, runtime } = chat;
  const source = session ?? row;
  // A history row alone says nothing about the turn in the hub's cached blocks.
  const retained = session ? undefined : previous;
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
    entry.content = { ...meta, session: { ...session, blocks, queuedMessages } };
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

export function phoneCommand(command: HostCommand, files: Attachment[] = []): RuntimeCommand | undefined {
  switch (command.type) {
    case "sendQueued":
      return { type: "queue.sendNow", id: command.messageId };
    case "moveQueued":
      return { type: "queue.move", id: command.messageId, index: command.index };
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
