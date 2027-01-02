import { useEffect, useRef, useSyncExternalStore } from "react";
import { snoozeState } from "../model/snooze";
import { endSnooze, snoozes, subscribeSnoozes } from "../model/snoozeStore";

/**
 * Opening a chat ends its snooze, however it was opened. The chat already on
 * screen when it is snoozed keeps its snooze; one that comes back while on
 * screen in the focused window is over at once.
 */
export function useSnoozeOpened(activeSessionId: string | undefined, focused: boolean): void {
  const list = useSyncExternalStore(subscribeSnoozes, snoozes);
  /** The last chat shown. Leaving for another view and back is not opening. */
  const shown = useRef(activeSessionId);
  /** Already asked to end: a failed write brings the row back, and must not loop. */
  const ended = useRef(new Set<string>());
  const end = (record: { sessionId: string; dueAt: number }) => {
    ended.current.add(`${record.sessionId}|${record.dueAt}`);
    endSnooze(record.sessionId, record.dueAt);
  };
  useEffect(() => {
    if (!activeSessionId) {
      return;
    }
    const opened = shown.current !== undefined && shown.current !== activeSessionId;
    shown.current = activeSessionId;
    const record = snoozes().find((item) => item.sessionId === activeSessionId);
    if (record && (opened || (focused && snoozeState(record, Date.now()) === "back"))) {
      end(record);
    }
  }, [activeSessionId, focused]);
  // A snooze that comes back, or loads, while its chat is on screen.
  useEffect(() => {
    const record = list.find((item) => item.sessionId === activeSessionId);
    if (
      record && focused && snoozeState(record, Date.now()) === "back" &&
      !ended.current.has(`${record.sessionId}|${record.dueAt}`)
    ) {
      end(record);
    }
    // Only when the list changes; the effect above follows the chat and focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list]);
}
