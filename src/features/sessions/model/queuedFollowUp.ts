import { TurnNotReadyError } from "../../../integrations/harness/core/types";
import { canSteerQueuedHead, queuedHead, STEER_GRACE_MS, UNCONFIRMED } from "./messageQueue";
import type { QueuedMessage, Session } from "./session";

/** Keep the pending message until the provider accepts it. Preparation is part of delivery. */
export async function deliverQueuedFollowUp<T>(options: {
  message: QueuedMessage;
  /** A window's Send now selects a specific row, even in a paused queue. */
  selected?: boolean;
  current: () => Session | undefined;
  observe?: (check: () => void) => () => void;
  isCurrentTurn: () => boolean;
  prepare: () => Promise<T>;
  steer: (prepared: T, canSend: () => boolean) => Promise<void>;
  delivered: () => void;
  deferred: () => void;
  failed: (error: string) => void;
}): Promise<boolean> {
  const stillSelected = (session: Session) =>
    options.selected && !session.pendingSwitch && !session.worktreeRemoved &&
    session.sendingQueuedMessageId === options.message.id &&
    session.queuedMessages?.includes(options.message);
  const canDeliver = () => {
    const session = options.current();
    if (!options.isCurrentTurn() || !session) return false;
    if (options.selected) {
      return session.busy && stillSelected(session);
    }
    return queuedHead(session) === options.message && canSteerQueuedHead(session);
  };
  if (!canDeliver()) return false;
  let submitted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    unsubscribe = options.observe?.(() => {
      if (timer !== undefined || (options.current()?.busy && options.isCurrentTurn())) return;
      if (!submitted) reject(new TurnNotReadyError("Turn ended during preparation"));
      else timer = setTimeout(() => reject(new Error(UNCONFIRMED)), STEER_GRACE_MS);
    });
  });
  try {
    const prepared = await Promise.race([options.prepare(), expired]);
    // An edit, cancellation, provider switch or stop during preparation must win.
    if (!canDeliver()) {
      const session = options.current();
      if (options.isCurrentTurn() && session && !session.busy && stillSelected(session)) {
        options.deferred();
      }
      return false;
    }
    submitted = true;
    await Promise.race([options.steer(prepared, () => !!canDeliver()), expired]);
  } catch (error) {
    // Stop owns the pause, but it cannot erase a late delivery error.
    const session = options.current();
    if (!options.isCurrentTurn() &&
        (!submitted || !session || !stillSelected(session) || error instanceof TurnNotReadyError)) return false;
    if (error instanceof TurnNotReadyError) options.deferred();
    else options.failed(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    unsubscribe?.();
    clearTimeout(timer);
  }
  options.delivered();
  return true;
}
