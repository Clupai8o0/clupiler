import { useEffect, useRef, useSyncExternalStore } from "react";
import { snoozeState } from "../model/snooze";
import { endSnooze, subscribeSnoozes, snoozes } from "../model/snoozeStore";

/**
 * A snooze that has come back is over once its chat is on screen in the
 * focused window, however the chat got there. One that is not due yet ends
 * only when the person picks the chat in the list or unsnoozes it: a chat
 * that is merely shown again (its tab, a closed tab falling back to it, a
 * Mono's chat left) keeps its snooze.
 */
export function useSnoozeOpened(activeSessionId: string | undefined, focused: boolean): void {
  const list = useSyncExternalStore(subscribeSnoozes, snoozes);
  /** Already asked to end: a failed write brings the row back, and must not loop. */
  const ended = useRef(new Set<string>());
  useEffect(() => {
    if (!activeSessionId || !focused) {
      return;
    }
    const record = list.find((item) => item.sessionId === activeSessionId);
    const key = record ? `${record.sessionId}|${record.dueAt}` : "";
    if (record && snoozeState(record, Date.now()) === "back" && !ended.current.has(key)) {
      ended.current.add(key);
      endSnooze(record.sessionId, record.dueAt);
    }
  }, [activeSessionId, focused, list]);
}
