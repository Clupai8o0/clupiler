import { isPreparingHandoff } from "./handoff";
import type { QueuedMessage, Session } from "./session";

export const STEER_GRACE_MS = 2_000;
export const UNCONFIRMED = "Delivery was not confirmed. Check the chat before sending this message again.";

/** Slash commands and mode changes must go through turn startup. */
export function needsOwnTurn(message: QueuedMessage): boolean {
  return !!message.monoSessionCompletion ||
    (!!message.intent && message.intent !== "default") ||
    /^\s*\/[^\s/\\]+(?=\s|$)/.test(message.text);
}

export function queuedHead(session: Session): QueuedMessage | undefined {
  return session.queuedMessages?.find(row => !row.error);
}

/** Resolve a phone's Move up against the queue at the time of the edit. */
export function moveQueuedMessage(
  queue: readonly QueuedMessage[],
  message: QueuedMessage,
  index: number | "up",
): QueuedMessage[] {
  const to = index === "up" ? queue.findIndex(row => row.id === message.id) - 1 : index;
  const next = queue.filter(row => row.id !== message.id);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, message);
  return next;
}

/** Send now lifts the previous pause at selection time. Stop or failure
 * during preparation can then pause the queue again without being undone. */
export function selectQueuedSteer(session: Session, message: QueuedMessage): Session {
  return { ...session, sendingQueuedMessageId: message.id, queueStatus: "active" };
}

export function sendQueuedNext(session: Session, message: QueuedMessage): Session {
  const queue = session.queuedMessages;
  if (!queue?.includes(message)) return session;
  return {
    ...session,
    queueStatus: session.sendingQueuedMessageId === message.id ? session.queueStatus : "active",
    queuedMessages: [{ ...message, error: undefined }, ...queue.filter(row => row !== message)],
  };
}

/** Hold auto-dispatch only while the item about to send is being edited. */
export function isEditingQueuedHead(session: Session): boolean {
  const head = queuedHead(session);
  return Boolean(head && session.editingQueuedMessageId === head.id);
}

export function dequeueQueuedMessage(
  session: Session,
  messageId: string,
): Session {
  const queuedMessages = (session.queuedMessages ?? []).filter(
    (message) => message.id !== messageId,
  );
  return {
    ...session,
    queuedMessages: queuedMessages.length > 0 ? queuedMessages : undefined,
    queueStatus: !queuedMessages.length ? undefined
      : queuedMessages.every(row => row.error) ? "paused" : session.queueStatus,
    editingQueuedMessageId:
      session.editingQueuedMessageId === messageId
        ? undefined
        : session.editingQueuedMessageId,
  };
}

/**
 * True when the idle session can send its queued head as a new turn.
 * Busy / paused / resuming / usage-limited / preparing-handoff /
 * editing-the-head all wait.
 */
export function canDispatchQueuedHead(session: Session): boolean {
  if (session.busy) return false;
  if (session.worktreePreparing || session.worktreeRemoved) return false;
  if (session.usageLimit) return false;
  if (session.queueStatus === "paused" || session.queueStatus === "resuming") {
    return false;
  }
  if (session.queueHolds?.length) return false;
  const head = queuedHead(session);
  if (!head) return false;
  if (isEditingQueuedHead(session)) return false;
  if (isPreparingHandoff(session)) return false;
  return true;
}

/** Monos deliver one waiting follow-up at a time after the provider is ready. */
export function canSteerQueuedHead(session: Session): boolean {
  const head = queuedHead(session);
  return (
    !!head &&
    !head.monoSessionCompletion &&
    !!session.busy &&
    !!session.turnReady &&
    !session.worktreePreparing &&
    !session.worktreeRemoved &&
    !session.pendingSwitch &&
    !session.usageLimit &&
    !(
      session.pendingQuestion && session.pendingQuestion.autoResolveAt == null
    ) &&
    session.queueStatus !== "paused" &&
    session.queueStatus !== "resuming" &&
    !isEditingQueuedHead(session) &&
    !isPreparingHandoff(session) &&
    head.intent !== "plan" &&
    head.intent !== "orchestrate"
  );
}

/** Resolve a queued row for auto-dispatch (head, idle) or an explicit Steer. */
export function queuedMessageForSubmit(
  session: Session,
  messageId: string,
  mode: "dispatch" | "steer",
): QueuedMessage | undefined {
  const message = session.queuedMessages?.find(
    (entry) => entry.id === messageId,
  );
  if (!message) return undefined;
  if (mode === "steer") return message.monoSessionCompletion ? undefined : message;
  if (queuedHead(session)?.id !== messageId) return undefined;
  if (!canDispatchQueuedHead(session)) return undefined;
  return message;
}
