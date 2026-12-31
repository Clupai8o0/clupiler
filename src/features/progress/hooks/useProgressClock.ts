import { useEffect, useEffectEvent } from "react";
import { sessionWorking } from "../../sessions/model/modelRuns";
import { sessionNeedsInput, type Session } from "../../sessions/model/session";
import { runProgressClock } from "../model/progress";

/**
 * Runs each session's progress clock while it works and can act, and pauses
 * it otherwise. Sessions without unfinished progress are left alone.
 */
export function useProgressClock(
  sessions: readonly Session[],
  /** Must start or pause the clock on the goals as they are by then. */
  run: (sessionId: string, running: boolean) => void,
)
{
  const sync = useEffectEvent((now: number) => {
    for (const session of sessions) {
      const progress = session.progress;
      if (
        !progress ||
        !progress.goals.length ||
        progress.current >= progress.goals.length ||
        progress.endedAt !== undefined
      ) {
        continue;
      }
      const running = sessionWorking(session, now) && !sessionNeedsInput(session);
      if (runProgressClock(progress, running, now) !== progress) {
        run(session.id, running);
      }
    }
  });

  useEffect(() => {
    sync(Date.now());
  }, [sessions]);
}
