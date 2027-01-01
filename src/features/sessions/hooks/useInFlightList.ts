import { useEffect, useRef } from "react";
import { isQuitSaving } from "../../../app/model/appLifecycle";
import type { WorkspaceTab } from "../../workspace/model/layout";
import { replaceInFlightSessions } from "../data/sessionStore";
import {
  inFlightRefs,
  inFlightSnapshotKey,
  shouldWriteInFlightSnapshot,
} from "../model/inFlight";
import type { Session } from "../model/session";

type UseInFlightListArgs = {
  sessions: Session[];
  tabs: WorkspaceTab[];
};

export function useInFlightList(args: UseInFlightListArgs) {
  const { sessions, tabs } = args;
  const inFlightSyncKey = useRef<string | null>(null);
  const sawInFlight = useRef(false);

  useEffect(() => {
    // The quit writes the final list; chats going idle now must not clear it.
    // Forget the last key, so a called-off quit writes the list again.
    if (isQuitSaving()) {
      inFlightSyncKey.current = null;
      return;
    }
    const refs = inFlightRefs(sessions, tabs);
    if (refs.length > 0) sawInFlight.current = true;
    const key = inFlightSnapshotKey(refs);
    if (
      !shouldWriteInFlightSnapshot(
        key,
        refs,
        inFlightSyncKey.current,
        sawInFlight.current,
      )
    ) {
      return;
    }
    inFlightSyncKey.current = key;
    void replaceInFlightSessions(refs).catch(() => undefined);
  }, [sessions, tabs]);

  return { inFlightSyncKey, sawInFlight };
}
