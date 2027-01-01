import type { Session } from "../model/session";
import { sendToOwner } from "./chatOwnership";

/**
 * What this window keeps of a chat another window runs. The pane shows what
 * the owner sends; this copy only holds the tab's place. It is never busy and
 * has no queue or limit, so nothing in this window acts on it.
 */
export function viewerShell(session: Session): Session {
  if (
    !session.busy &&
    !session.queuedMessages &&
    !session.queueStatus &&
    !session.usageLimit &&
    !session.jobs &&
    !session.pendingQuestion &&
    !session.pendingSwitch
  ) {
    return session;
  }
  return {
    ...session,
    busy: false,
    queuedMessages: undefined,
    queueStatus: undefined,
    usageLimit: undefined,
    jobs: undefined,
    pendingQuestion: undefined,
    pendingSwitch: undefined,
  };
}

export const EDIT_IN_OWNER = "The last message is edited in the window that runs this chat.";

const lateListeners = new Set<(problem: string) => void>();

/**
 * A refusal that came after the pane it belongs to was gone: the chat moved
 * to this window while the other one still had the request. The notice above
 * the chat went with the pane, so it is shown by whoever listens here.
 */
export function reportLateProblem(problem: string): void {
  for (const listener of [...lateListeners]) listener(problem);
}

export function subscribeLateProblems(listener: (problem: string) => void): () => void {
  lateListeners.add(listener);
  return () => {
    lateListeners.delete(listener);
  };
}

/** A pane button a watching window passes to the owner, by handler name. */
export type RelayedAction = { name: string; args: unknown[] };

/**
 * The pane handlers a watching window may ask the owner to run. Each takes
 * the chat id first and plain data after it. Anything else stays in the
 * window it was clicked in, or is switched off there.
 */
export const RELAYED_HANDLERS = [
  "onSubmit",
  "onSaveDraft",
  "onRemoveDraft",
  "onStop",
  "onCompactContext",
  "onApproval",
  "onQuestionReply",
  "onQuestionInteraction",
  "onDeleteQueuedMessage",
  "onEditQueuedMessage",
  "onSteerQueuedMessage",
  "onMoveQueuedMessage",
  "onResumeQueue",
  "onStopJob",
  "onUsageLimitResume",
  "onUsageLimitResumeAtReset",
  "onUsageLimitDismiss",
  "onUsageLimitAccountChange",
  "onModelChange",
  "onModelSettingsChange",
  "onRuntimeModeChange",
  "onBuildPlan",
  "onDismissProgress",
  "onChecklistToggle",
  "onChecklistReorder",
] as const;

export type RelayedHandler = (typeof RELAYED_HANDLERS)[number];

const relayed = new Set<string>(RELAYED_HANDLERS);

export function isRelayedAction(value: unknown): value is RelayedAction {
  if (typeof value !== "object" || value === null) return false;
  const action = value as Partial<RelayedAction>;
  return (
    typeof action.name === "string" &&
    relayed.has(action.name) &&
    Array.isArray(action.args)
  );
}

/** Asks the owner to run one of its pane handlers for this chat. */
export function relayToOwner(
  chatId: string,
  name: RelayedHandler,
  args: unknown[],
): Promise<unknown> {
  const action: RelayedAction = { name, args };
  return sendToOwner(chatId, action);
}

type Handlers = Partial<Record<string, unknown>>;

/**
 * The owner's side: run what a watching window asked for, with the same
 * handlers this window's own pane uses.
 */
export async function runRelayedAction(
  chatId: string,
  action: unknown,
  held: boolean,
  handlers: Handlers,
): Promise<unknown> {
  if (!isRelayedAction(action)) throw new Error("Unknown chat action.");
  if (!held) throw new Error("That window no longer has this chat.");
  // Editing the last message rewinds the chat to it. The other window may
  // not have seen the newest turn yet, and would cut that one instead.
  if (action.name === "onSubmit" && (action.args[2] as { resendEdited?: boolean } | undefined)?.resendEdited) {
    throw new Error(EDIT_IN_OWNER);
  }
  const handler = handlers[action.name];
  if (typeof handler !== "function") {
    throw new Error("That is not available for this chat.");
  }
  const result: unknown = await (handler as (...args: unknown[]) => unknown)(
    chatId,
    ...action.args,
  );
  // Only yes or no means anything to the other window.
  return typeof result === "boolean" ? result : null;
}
