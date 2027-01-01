import { recordMonoSpawnedSession } from "../../monos/model/monoSpawnedSessions";
import { orchestrator } from "../../orchestration/model/orchestration";
import { sameProjectPath } from "../../projects/model/recents";
import { getSession } from "../../sessions/data/sessionStore";
import { sessionDraftBlock, type MonoSpawnedSession, type Session } from "../../sessions/model/session";
import type { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { viewsChat } from "../../sessions/owner/chatOwnership";
import { chatAsRun } from "../../sessions/owner/chatWrite";
import { relayToOwner, reportLateProblem } from "../../sessions/owner/viewedChat";
import type { SubmitOptions } from "../../sessions/runtime/chatTurns";

/** A retry can ask for the same link after the Mono has started a new turn. */
export function attachMonoLaunch(store: SessionStateStore, id: string, turn: string, entry: MonoSpawnedSession) {
  const mono = store.ref.current.find((session) => session.id === id);
  if (!mono?.blocks.some((block) => block.id === turn && block.role === "user")) {
    return false;
  }
  const updated = recordMonoSpawnedSession(mono, turn, entry);
  if (updated !== mono) {
    store.setState(store.ref.current.map((chat) => chat.id === id ? updated : chat));
  }
  return true;
}

export function rememberMonoLaunch(store: SessionStateStore, id: string, turn: string, entry: MonoSpawnedSession) {
  if (!viewsChat(id)) {
    attachMonoLaunch(store, id, turn, entry);
    return;
  }
  // The launch already succeeded. A missing link must not make it run again.
  void relayToOwner(id, "onMonoLaunch", [turn, entry]).catch(() => false).then((linked) => {
    if (linked !== true) {
      reportLateProblem("The session started, but the other window could not link it in the Mono chat.");
    }
  });
}

/** A saved transcript can answer a read, but cannot tell us it is safe to send. */
export async function sessionForAppRead(id: string, mine: Session | undefined) {
  return (await chatAsRun(id, mine)) ?? getSession(id);
}

/** A repeated request still counts even if the chat has started work since. */
export async function appMessageTarget(
  id: string,
  mine: Session | null,
  prompt: string,
  requestId: string,
  canCommunicate: (chat: Session) => Promise<boolean>,
  authorizedProject: string | undefined,
) {
  const target = await chatAsRun(id, mine ?? undefined);
  if (!target && viewsChat(id)) {
    throw new Error("This session runs in another window that has not answered yet. Try again in a moment.");
  }
  if (!target || target.orchestrationLeadId ||
      (viewsChat(id) && authorizedProject !== undefined && !sameProjectPath(target.cwd, authorizedProject)) ||
      !(await canCommunicate(target))) {
    throw new Error("Session is unavailable in this project");
  }
  return { target, previous: checkAppMessage(target, prompt, requestId) };
}

/** A blank chat can move to another project before the owner starts the turn. */
export function canStartAppMessage(chat: Session, allowed: NonNullable<SubmitOptions["appTarget"]>) {
  return typeof allowed.cwd === "string" && sameProjectPath(chat.cwd, allowed.cwd) &&
    (!allowed.supervisedMcp || chat.runtimeMode === "supervised") &&
    !chat.orchestrationLeadId && !orchestrator.run(chat.id);
}

/** Check again on delivery, in case the owner has changed since its last copy. */
export function checkAppMessage(target: Session, prompt: string, requestId: string) {
  if (target.orchestrationLeadId || orchestrator.run(target.id)) {
    throw new Error("Session is unavailable in this project");
  }
  const block = target.blocks.find((entry) => entry.appRequestId === requestId);
  // A request another window passed on is queued under its own id, and
  // stays so when the chat later moves to this window.
  const previous = block ?? target.queuedMessages?.find((entry) => entry.id === requestId);
  if (previous) {
    if (previous.text !== prompt) {
      throw new Error("Request ID was already used with another prompt");
    }
    return { draft: !!block?.draft };
  }
  if (target.busy) {
    throw new Error("Session is busy; try again when it finishes");
  }
  if (sessionDraftBlock(target)) {
    throw new Error("Session already has a draft; send or remove it first");
  }
}
