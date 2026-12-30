import { useRef } from "react";
import { isLiveAgentSession } from "../model/liveAgents";
import type { Session } from "../model/session";
import { nextUnseenFinishedSessions } from "../model/sessionDone";

export function useUnseenFinishedSessions(
  sessions: Session[],
  busySessionIds: ReadonlySet<string>,
  activeSessionId?: string,
  /** Changes when the user clears the bell's list: every mark goes. */
  clearToken = 0,
  failedOrLimitedIds?: ReadonlySet<string>,
): Set<string> {
  const busyForDoneRef = useRef(busySessionIds);
  const focusedForDoneRef = useRef(activeSessionId);
  const excludedRef = useRef(failedOrLimitedIds);
  const unseenFinishedRef = useRef<Set<string>>(new Set());
  const clearedRef = useRef(clearToken);
  if (clearedRef.current !== clearToken) {
    clearedRef.current = clearToken;
    if (unseenFinishedRef.current.size > 0) unseenFinishedRef.current = new Set();
  }
  if (
    busyForDoneRef.current !== busySessionIds ||
    focusedForDoneRef.current !== activeSessionId ||
    excludedRef.current !== failedOrLimitedIds
  ) {
    const untrackedIds = new Set(failedOrLimitedIds);
    for (const session of sessions) {
      if (!isLiveAgentSession(session)) untrackedIds.add(session.id);
    }
    unseenFinishedRef.current = nextUnseenFinishedSessions({
      previousBusyIds: busyForDoneRef.current,
      busyIds: busySessionIds,
      previousUnseenIds: unseenFinishedRef.current,
      focusedSessionId: activeSessionId,
      untrackedIds,
    });
    busyForDoneRef.current = busySessionIds;
    focusedForDoneRef.current = activeSessionId;
    excludedRef.current = failedOrLimitedIds;
  }
  return unseenFinishedRef.current;
}
