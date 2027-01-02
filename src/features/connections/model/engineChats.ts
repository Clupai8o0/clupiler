import { useEffect, useMemo, useRef, useState } from "react";
import type { LiveAgent } from "../../sessions/model/liveAgents";
import { newSession, sessionDisplayTitle, type Session } from "../../sessions/model/session";
import { nextUnseenFinishedSessions } from "../../sessions/model/sessionDone";
import { feedMuted } from "../../mute/model/mute";
import { REMOTE_HISTORY_CHANGE, remoteRequest, remoteSessionFor } from "./connections";
import { isRemoteProjectPath } from "../../projects/model/recents";
import { localFolderFor } from "./localEngineProjects";
import type { HostChat, HostChats } from "./protocol";
import { remoteProjectKey } from "./remoteProjects";

/** A chat this computer's engine runs itself: one started on a phone or with
 * the `monocode` command. The window has no session for it. */
export type EngineChat = Pick<LiveAgent, "id" | "cwd" | "title" | "harness"> & {
  /** The engine's `remote://` address of the folder, for opening the chat. */
  project: string;
  state: "running" | "needs" | "idle" | "interrupted";
  background?: number;
  waiting?: true;
  /** What waits for the user, when `state` is "needs". */
  asks?: EngineAsk;
  /** How the last turn ended, when `state` is "idle". */
  said?: { at: number; line: string };
};

export type EngineAsk = {
  kind: "approval" | "question";
  requestId: number;
  /** The turn that asks: request ids start over in a later one. */
  runId: string;
  line: string;
};

export const NO_ENGINE_CHATS: readonly EngineChat[] = Object.freeze([]);

function askOf({ request, updatedAt }: HostChat): EngineAsk {
  // Left over from a run that ended: the chat still waits, without a request.
  if (!request) return { kind: "question", requestId: -1, runId: `${updatedAt}`, line: "" };
  const { kind, requestId, runId } = request;
  return { kind, requestId, runId, line: (kind === "approval" ? request.title : request.question?.prompt) ?? "" };
}

/** The rows of a `chats.list` answer that are this engine's own. Chats of other
 * machines are listed too, and are not work in a folder on this computer. */
export function engineChatsFrom(
  environmentId: string,
  { projects, ids }: Pick<HostChats, "projects" | "ids">,
  rows: ReadonlyMap<string, HostChat>,
): EngineChat[] {
  const keys = new Map(
    projects
      .filter((project) => project.machine.id === environmentId)
      .map((project) => [project.id, remoteProjectKey(environmentId, project.cwd)]),
  );
  const chats: EngineChat[] = [];
  for (const id of ids) {
    const row = rows.get(id);
    const project = row && keys.get(row.projectId);
    if (!row || !project) continue;
    chats.push({
      id,
      project,
      cwd: localFolderFor(project),
      title: sessionDisplayTitle(row.title, row.harness),
      harness: row.harness,
      state: row.needsInput ? "needs" : row.status,
      ...(row.background && { background: row.background }),
      ...(row.waiting && { waiting: row.waiting }),
      ...(row.needsInput ? { asks: askOf(row) } : {}),
      ...(!row.needsInput && row.status === "idle" ? { said: { at: row.updatedAt, line: row.line ?? "" } } : {}),
    });
  }
  return chats;
}

/** Reads the engine's chats. Rows that did not change since the last read are
 * not sent again. */
export function engineChatReader(machineId: string, environmentId: string) {
  let rows = new Map<string, HostChat>();
  return async (): Promise<EngineChat[]> => {
    // Live work can disappear on a crash without changing the saved revision.
    const known = Object.fromEntries([...rows].filter(([, row]) => !row.background).map(([id, row]) => [id, row.revision]));
    const answer = await remoteRequest<HostChats>(machineId, "chats.list", { known });
    const fresh = new Map(answer.chats.map((chat) => [chat.id, chat]));
    const next = new Map<string, HostChat>();
    for (const id of answer.ids) {
      const row = fresh.get(id) ?? rows.get(id);
      if (row) next.set(id, row);
    }
    rows = next;
    feedMuted([...rows.values()]);
    return engineChatsFrom(environmentId, answer, rows);
  };
}

export function sameEngineChats(a: readonly EngineChat[], b: readonly EngineChat[]): boolean {
  return a.length === b.length && a.every((chat, index) => {
    const other = b[index];
    return chat.id === other.id && chat.cwd === other.cwd && chat.title === other.title &&
      chat.harness === other.harness && chat.state === other.state && chat.background === other.background &&
      chat.waiting === other.waiting && chat.project === other.project &&
      chat.asks?.kind === other.asks?.kind && chat.asks?.requestId === other.asks?.requestId &&
      chat.asks?.runId === other.asks?.runId && chat.asks?.line === other.asks?.line &&
      chat.said?.at === other.said?.at && chat.said?.line === other.said?.line;
  });
}

/** The chat as the window's own code reads one: its name, folder, open request
 * and last reply. For the bell, the banners and the Dock count, never for a tab. */
export function engineChatSession({ id, cwd, title, harness, asks, said }: EngineChat): Session {
  const session: Session = { ...newSession(harness, cwd), id, title };
  if (asks?.kind === "approval") {
    const { requestId, line } = asks;
    session.blocks = [{ id: `${id}|${requestId}`, role: "approval", text: line, approval: { requestId } }];
  } else if (asks) {
    session.pendingQuestion = { requestId: asks.requestId, title: asks.line, questions: [] };
  } else if (said) {
    session.blocks = [{ id: `${id}|${said.at}`, role: "assistant", text: said.line }];
  }
  return session;
}

export type EngineChatWork = {
  /** What the project rows show, in the shape of the window's own chats. */
  agents: LiveAgent[];
  /** Finished since this window opened, and not looked at yet. */
  doneIds: ReadonlySet<string>;
  /** Chats waiting for the user. */
  waiting: readonly Session[];
  /** The turn each of those chats asks in. */
  runs: ReadonlyMap<string, string>;
  /** Tabs that show one of the chats: tab session id to chat id. */
  tabs: ReadonlyMap<string, string>;
  /** Whether the chat a tab shows is working. A hidden tab does not read its
   * chat, so its own copy can be behind. */
  working: ReadonlyMap<string, boolean>;
  /** Whether the chat a tab shows is waiting on shell or other work only. */
  waitingTabs: ReadonlyMap<string, boolean>;
};

const chatsInTabs = (tabIds: string) =>
  tabIds.split("\n").map((id) => (id && remoteSessionFor(id)) || "").join("\n");

/** The engine chat each tab shows. A tab can move to another chat and keep its own id. */
function useEngineTabs(
  chats: readonly EngineChat[],
  sessions: readonly Pick<Session, "id" | "cwd">[],
): ReadonlyMap<string, string> {
  const tabIds = sessions.filter(({ cwd }) => isRemoteProjectPath(cwd)).map(({ id }) => id).join("\n");
  const [moves, setMoves] = useState(0);
  const shown = useMemo(() => chatsInTabs(tabIds), [tabIds, moves]);
  useEffect(() => {
    if (!tabIds) return;
    const check = () => {
      if (chatsInTabs(tabIds) !== shown) setMoves((count) => count + 1);
    };
    // One may have moved between the render and this effect.
    check();
    window.addEventListener(REMOTE_HISTORY_CHANGE, check);
    return () => window.removeEventListener(REMOTE_HISTORY_CHANGE, check);
  }, [tabIds, shown]);
  return useMemo(() => {
    // Chats of other machines are in tabs too.
    const known = new Set(chats.map(({ id }) => id));
    const chatIds = shown.split("\n");
    return new Map(tabIds.split("\n").map((id, index) => [id, chatIds[index]] as const)
      .filter(([, chatId]) => known.has(chatId)));
  }, [chats, tabIds, shown]);
}

function useFinishedChats(
  chats: readonly EngineChat[],
  openId: string | undefined,
  clearToken: number,
): ReadonlySet<string> {
  const last = useRef({ chats: NO_ENGINE_CHATS, openId, clearToken, finished: new Set<string>() });
  const { current } = last;
  if (current.chats !== chats || current.openId !== openId || current.clearToken !== clearToken) {
    const live = (list: readonly EngineChat[]) =>
      new Set(list.filter(({ state }) => state === "running" || state === "needs").map(({ id }) => id));
    const previousBusyIds = live(current.chats);
    const previousUnseenIds = current.clearToken === clearToken ? current.finished : new Set<string>();
    // A chat that was archived, deleted or cut off is not done, also not once it is back.
    const idle = new Set(chats.filter(({ state }) => state === "idle").map(({ id }) => id));
    const untrackedIds = new Set([...previousBusyIds, ...previousUnseenIds].filter((id) => !idle.has(id)));
    last.current = {
      chats,
      openId,
      clearToken,
      finished: nextUnseenFinishedSessions({
        previousBusyIds, busyIds: live(chats), previousUnseenIds, focusedSessionId: openId, untrackedIds,
      }),
    };
  }
  return last.current.finished;
}

/** What the engine's chats add to the project rows and the needs-you state. An
 * opened one is a tab session with its own id, matched here to its chat. */
export function useEngineChatWork(
  chats: readonly EngineChat[],
  sessions: readonly Pick<Session, "id" | "cwd">[],
  activeSessionId: string | undefined,
  clearToken: number,
): EngineChatWork {
  const tabs = useEngineTabs(chats, sessions);
  const finished = useFinishedChats(chats, activeSessionId && tabs.get(activeSessionId), clearToken);
  const { waiting, runs } = useMemo(() => {
    const asking = chats.filter(({ state }) => state === "needs");
    return {
      waiting: asking.map(engineChatSession),
      runs: new Map(asking.map(({ id, asks }) => [id, asks?.runId ?? ""])),
    };
  }, [chats]);
  return useMemo(() => {
    const agents: LiveAgent[] = [];
    const doneIds = new Set<string>();
    for (const { state, asks, background, waiting: onlyWaiting, said: _said, project: _project, ...chat } of chats) {
      if (finished.has(chat.id)) doneIds.add(chat.id);
      const done = finished.has(chat.id) &&
        (!background || (!!onlyWaiting && state !== "running" && state !== "needs"));
      if (!done && !background && state !== "running" && state !== "needs") continue;
      const activity = done
        ? "Done"
        : asks
          ? asks.line || "Waiting for you"
          : onlyWaiting
            ? backgroundActivity(chat.id, chats)
            : "Working";
      agents.push({
        ...chat,
        activity,
        needsApproval: state === "needs",
        done,
        ...(onlyWaiting && !done && state !== "needs" ? { waiting: true } : {}),
      });
    }
    const workingChats = new Set(
      chats.filter(({ state, background, waiting: onlyWaiting }) =>
        state === "running" || (state !== "needs" && background && !onlyWaiting)).map(({ id }) => id),
    );
    const waitingChats = new Set(
      chats.filter(({ state, waiting: onlyWaiting, background }) =>
        state !== "running" && state !== "needs" && onlyWaiting && background).map(({ id }) => id),
    );
    const working = new Map([...tabs].map(([tabId, chatId]) => [tabId, workingChats.has(chatId)]));
    const waitingTabs = new Map([...tabs].map(([tabId, chatId]) => [tabId, waitingChats.has(chatId)]));
    return { agents, doneIds, waiting, runs, tabs, working, waitingTabs };
  }, [chats, finished, waiting, runs, tabs]);
}

function backgroundActivity(id: string, chats: readonly EngineChat[]): string {
  const row = chats.find((chat) => chat.id === id);
  if (!row?.background) return "Background work";
  return row.background === 1 ? "Background work" : `${row.background} background jobs`;
}
