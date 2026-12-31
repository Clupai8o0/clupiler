import { useEffect, useEffectEvent } from "react";
import { sessionActiveWorking } from "../../sessions/model/modelRuns";
import { sessionNeedsInput, type Session } from "../../sessions/model/session";
import { runProgressClock } from "../model/progress";

/**
 * Runs each session's progress clock while it works and can act, and pauses
 * it otherwise: a command left running behind a finished turn is waiting, not
 * working. Sessions without unfinished progress are left alone.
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
      const running = sessionActiveWorking(session, now) && !sessionNeedsInput(session);
      if (runProgressClock(progress, running, now) !== progress) {
        run(session.id, running);
      }
    }
  });

  useEffect(() => {
    sync(Date.now());
  }, [sessions]);
}
