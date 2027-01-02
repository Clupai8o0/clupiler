import type { HostSessionSummary } from "../../connections/model/protocol";
import type { SessionSummary } from "../data/sessionStore";
import type { SessionListDropTarget } from "./sessionFolders";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Which of the inset sidebar's date groups a session's last activity is in. */
export function sessionAgeLabel(updatedAt: number, now: number): string {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const startOfToday = today.getTime();
  if (updatedAt >= startOfToday) return "Today";
  if (updatedAt >= startOfToday - DAY_MS) return "Yesterday";
  if (updatedAt >= startOfToday - 6 * DAY_MS) return "Last 7 days";
  return "Older";
}

/** The session among `ids` that started `id` through the app CLI, if any. */
export function startedSessionCaller(
  id: string,
  ids: ReadonlySet<string>,
): string | undefined {
  if (!id.startsWith("app-")) return undefined;
  const rest = id.slice("app-".length);
  // The longest listed prefix, since IDs and request IDs both use hyphens.
  for (let index = rest.lastIndexOf("-"); index > 0;) {
    const candidate = rest.slice(0, index);
    if (candidate !== id && ids.has(candidate)) return candidate;
    index = rest.lastIndexOf("-", index - 1);
  }
  return undefined;
}

export type StartedNode<T> = { session: T; children: StartedNode<T>[] };

/** The top chat is level one; anything deeper than this shows at this level. */
const STARTED_DEPTH = 4;

/**
 * Sessions started through the app CLI are named `app-<caller>-<request>`, so
 * each finds its caller among the listed sessions. `roots` holds the tree under
 * each top-level session that started any. Sessions whose caller is not listed,
 * such as a Mono's, and sessions in a loop of callers stay at the top.
 */
export function groupStartedSessions<T extends { id: string }>(
  sessions: readonly T[],
  callerOf: (
    id: string,
    ids: ReadonlySet<string>,
  ) => string | undefined = startedSessionCaller,
  /** Chats shown in a place of their own (pinned, in a folder, snoozed). */
  loose: (session: T) => boolean = () => false,
): {
  roots: ReadonlyMap<string, StartedNode<T>>;
  childIds: ReadonlySet<string>;
} {
  const ids = new Set(sessions.map((session) => session.id));
  const callers = new Map<string, string>();
  for (const session of sessions) {
    const caller = loose(session) ? undefined : callerOf(session.id, ids);
    if (caller && ids.has(caller)) {
      callers.set(session.id, caller);
    }
  }
  const looped = [...callers.keys()].filter((id) => {
    const seen = new Set<string>();
    for (let up = callers.get(id); up && !seen.has(up); up = callers.get(up)) {
      if (up === id) {
        return true;
      }
      seen.add(up);
    }
    return false;
  });
  for (const id of looped) {
    callers.delete(id);
  }
  const nodes = new Map<string, StartedNode<T>>(
    sessions.map((session) => [session.id, { session, children: [] }]),
  );
  const roots = new Map<string, StartedNode<T>>();
  const childIds = new Set<string>();
  for (const session of sessions) {
    // Callers from the top chat down.
    const above: string[] = [];
    for (let up = callers.get(session.id); up; up = callers.get(up)) {
      above.unshift(up);
    }
    if (!above.length) {
      continue;
    }
    const parent = above[Math.min(above.length, STARTED_DEPTH - 1) - 1]!;
    childIds.add(session.id);
    nodes.get(parent)!.children.push(nodes.get(session.id)!);
    roots.set(above[0]!, nodes.get(above[0]!)!);
  }
  return { roots, childIds };
}

/** The list's order with every started chat after its caller, as drawn. */
export function startedNavigationIds<T extends { id: string }>(
  ids: readonly string[],
  roots: ReadonlyMap<string, StartedNode<T>>,
): string[] {
  const out: string[] = [];
  const under = (node: StartedNode<T>) => {
    for (const child of node.children) {
      out.push(child.session.id);
      under(child);
    }
  };
  for (const id of ids) {
    out.push(id);
    const node = roots.get(id);
    if (node) {
      under(node);
    }
  }
  return out;
}

export function sessionListDropFromPoint(
  x: number,
  y: number,
  draggedId: string,
): SessionListDropTarget | null {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  if (el.closest("[data-reminder-sessions]")) return null;
  const card = el.closest("[data-session-card]") as HTMLElement | null;
  const cardId = card?.dataset.sessionCard;
  if (cardId === draggedId) return null;
  const folder = el.closest("[data-session-folder]") as HTMLElement | null;
  const folderId = folder?.dataset.sessionFolder;
  if (folderId && cardId && card && folder.contains(card)) {
    return { kind: "folder", id: folderId };
  }
  if (cardId) return { kind: "session", id: cardId };
  if (folderId) return { kind: "folder", id: folderId };
  return null;
}

export function formatGitLabel(repo?: string, branch?: string): string {
  if (repo && branch) return `${repo}/${branch}`;
  return branch || repo || "";
}

export function formatRelative(value: number, now: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  const seconds = Math.max(0, Math.round((now - value) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(new Date(value));
  } catch {
    return "";
  }
}

export function hostSessionSummary(session: HostSessionSummary, cwd: string): SessionSummary {
  return {
    id: session.id,
    cwd,
    harness: session.harness,
    model: session.model ?? "",
    runtimeMode: session.runtimeMode ?? "supervised",
    providerSessionId: session.providerSessionId ?? undefined,
    title: session.title,
    createdAt: session.createdAt ?? session.updatedAt,
    updatedAt: session.updatedAt,
    archived: session.archived,
    pinned: session.pinned,
    muted: session.muted,
    linkedWorkItem: session.linkedWorkItem,
    draft: session.draft,
    repo: session.repo,
    branch: session.branch,
    worktreeCwd: session.worktreeCwd,
    startedOn: session.startedOn,
  };
}
