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

export function validQueueText(text: unknown): text is string {
  return typeof text === "string" && text.length <= 256_000 && !text.includes("\0");
}

export function queueEditError(message: QueuedMessage, text: string): string | undefined {
  if (message.monoSessionCompletion) return "This message can't be edited";
  if (!validQueueText(text) || (!text.trim() && !message.attachments.length && !message.noteCard && !message.handoffCard)) {
    return "Invalid prompt";
  }
}

export function pausedForRowErrors(session: Session): boolean {
  return session.queueStatus === "paused" && !session.queueStopped &&
    !session.queueHolds?.length && !session.usageLimit && !!session.queuedMessages?.every(row => row.error);
}

export function editQueuedMessage(session: Session, id: string, text: string): Session {
  const queue = session.queuedMessages;
  if (!queue?.some(message => message.id === id)) return session;
  return {
    ...session,
    queuedMessages: queue.map(message => message.id === id ? { ...message, text, error: undefined } : message),
    queueStatus: pausedForRowErrors(session) ? "active" : session.queueStatus,
    editingQueuedMessageId: session.editingQueuedMessageId === id ? undefined : session.editingQueuedMessageId,
  };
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
  return { ...session, sendingQueuedMessageId: message.id, queueStatus: "active", queueStopped: undefined };
}

/** Starts the id of the message that finishes a turn stopped for more effort. */
export const SEND_ON_ID = "continue:";

/** Next, but behind a waiting send-on: the stopped task is finished first. */
export function sendQueuedNext(session: Session, message: QueuedMessage): Session {
  const queue = session.queuedMessages;
  if (!queue?.includes(message)) return session;
  const rest = queue.filter(row => row !== message);
  const first = rest[0]?.id.startsWith(SEND_ON_ID) ? rest.splice(0, 1) : [];
  return {
    ...session,
    queueStatus: session.sendingQueuedMessageId === message.id ? session.queueStatus : "active",
    queueStopped: session.sendingQueuedMessageId === message.id ? session.queueStopped : undefined,
    queuedMessages: [...first, { ...message, error: undefined }, ...rest],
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
    queueStopped: queuedMessages.length && session.queueStatus === "paused" && !pausedForRowErrors(session)
      ? true : undefined,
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

/** Send now picked this row while the turn ran: the turn is stopped for it only
 * if the row is still the one that would run next. */
export function stopsForQueuedRow(session: Session, messageId: string): boolean {
  return (
    queuedHead(session)?.id === messageId &&
    canDispatchQueuedHead({ ...session, busy: false })
  );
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
