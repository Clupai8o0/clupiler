import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { OrchestrationRun } from "../../features/orchestration/model/orchestration";
import { savedProgress } from "../../features/progress/model/progress";
import { rememberLoadedSession } from "../../features/sessions/data/sessionCache";
import { shouldPersistSession } from "../../features/sessions/data/sessionStore";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import type { Session } from "../../features/sessions/model/session";
import { usageResetLookups } from "../../features/sessions/model/usageLimit";
import { viewsChat, watchesChat } from "../../features/sessions/owner/chatOwnership";
import {
  leafIds,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import {
  forgetHarnessSession,
  parkIdleHarnessSession,
} from "../../integrations/harness/core/registry";
import { listMonos } from "../../features/monos/model/mono";
import { isHabitRun } from "../../features/monos/model/monoHabits";

const SESSION_DETACH_DELAY_MS = 250;

/** Arming a continuation clears the alert, but the timer reads loaded chats. */
export function hasScheduledResume(session: Session): boolean {
  const limit = session.usageLimit;
  return !!limit?.resumeAtReset && (limit.resetsAt != null || !!usageResetLookups.get(limit)?.pending);
}

/** The lead and the agents of every run that goes on: they stay this
 * window's, loaded, whatever is closed around them. */
export function goingRunChatIds(runs: readonly OrchestrationRun[]): Set<string> {
  const ids = new Set<string>();
  for (const run of runs) {
    if (run.status !== "active" && run.status !== "paused") continue;
    ids.add(run.leadId);
    for (const task of run.tasks) ids.add(task.sessionId);
  }
  return ids;
}

/** These chats already have a view or a run keeping them loaded. */
export function attachedSessionIds(
  sessions: readonly Session[],
  tabs: readonly WorkspaceTab[],
  orchestrationRuns: readonly OrchestrationRun[],
): Set<string> {
  const visibleIds = new Set(tabs.flatMap((tab) => leafIds(tab.layout)));
  // Inbox and resident agents own panes independently of project tabs. Keep
  // their drafts and attachments mounted when the user switches views.
  const residents = new Set(listMonos().map((mono) => mono.sessionId));
  for (const session of sessions) {
    // A habit's hidden run is removed by its scheduler when it ends.
    if (session.inboxAsk || residents.has(session.id) || isHabitRun(session.id)) {
      visibleIds.add(session.id);
    }
  }
  // A lead stays loaded while its run goes on. Let go, another window could
  // open it as its own and take the run's working agents for lost ones.
  for (const run of orchestrationRuns) {
    if (["active", "paused"].includes(run.status)) visibleIds.add(run.leadId);
  }
  // Internal workers stay attached to the lead, even while idle between
  // turns. They must not be discarded merely because they have no tab.
  for (const session of sessions) {
    const lead = session.orchestrationLeadId;
    if (!lead) continue;
    if (
      visibleIds.has(lead) ||
      orchestrationRuns.some(
        (run) => run.leadId === lead && ["active", "paused"].includes(run.status),
      )
    ) {
      visibleIds.add(session.id);
    }
  }
  return visibleIds;
}

export function useIdleSessionDetach({
  sessions,
  sessionsRef,
  tabs,
  tabsRef,
  orchestrationRuns,
  keepLoadedIds,
  keptNeeds,
  openingSessionIds,
  loadedSessionCache,
  skipForgetSessionIds,
  persistSession,
  setSessions,
}: {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  tabs: WorkspaceTab[];
  tabsRef: RefObject<WorkspaceTab[]>;
  orchestrationRuns: OrchestrationRun[];
  keepLoadedIds: ReadonlySet<string>;
  keptNeeds: readonly string[];
  openingSessionIds: RefObject<Set<string>>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  skipForgetSessionIds: RefObject<Set<string>>;
  persistSession: (session: Session | undefined) => void;
  setSessions: Dispatch<SetStateAction<Session[]>>;
}) {
  // Dropping a session re-renders the whole app, so it waits until a switch
  // has painted, and a burst of switches pays for it once.
  const orchestrationRunsRef = useRef(orchestrationRuns);
  orchestrationRunsRef.current = orchestrationRuns;
  const keepLoadedRef = useRef(keepLoadedIds);
  keepLoadedRef.current = keepLoadedIds;
  const keptNeedsRef = useRef(keptNeeds);
  keptNeedsRef.current = keptNeeds;
  const detachTimer = useRef<number | null>(null);
  const detachIdleSessions = useCallback(() => {
    detachTimer.current = null;
    const sessions = sessionsRef.current;
    const visibleIds = attachedSessionIds(
      sessions,
      tabsRef.current,
      orchestrationRunsRef.current,
    );
    for (const sessionId of visibleIds) {
      openingSessionIds.current.delete(sessionId);
      loadedSessionCache.current.delete(sessionId);
    }
    let detached = false;
    for (const session of sessions) {
      if (
        visibleIds.has(session.id) ||
        session.busy ||
        openingSessionIds.current.has(session.id) ||
        skipForgetSessionIds.current.has(session.id)
      ) continue;
      // Alerts and scheduled continuations need resume state, but no warm CLI.
      if (hasScheduledResume(session) || keptNeedsRef.current.includes(session.id)) {
        parkIdleHarnessSession(session.id);
        continue;
      }
      if (keepLoadedRef.current.has(session.id)) continue;
      // Another window shows this chat and is sent it from here.
      if (watchesChat(session.id)) continue;
      detached = true;
      // Another window runs this chat: its saved row, its stream and its
      // agent are that window's, and this copy is only a tab's place.
      if (viewsChat(session.id)) continue;
      if (shouldPersistSession(session)) {
        rememberLoadedSession(loadedSessionCache.current, session);
      }
      // The time since the last save: a running clock alone does not save a chat.
      persistSession(
        session.progress?.since === undefined
          ? session
          : { ...session, progress: savedProgress(session.progress, Date.now()) },
      );
      for (const harness of sessionChildHarnesses(session)) {
        void forgetHarnessSession(harness, session.id);
      }
    }
    if (!detached) return;
    setSessions((prev) =>
      prev.filter(
        (session) =>
          visibleIds.has(session.id) ||
          session.busy ||
          hasScheduledResume(session) ||
          openingSessionIds.current.has(session.id) ||
          keepLoadedRef.current.has(session.id) ||
          watchesChat(session.id) ||
          skipForgetSessionIds.current.has(session.id),
      ),
    );
  }, [
    sessionsRef,
    tabsRef,
    openingSessionIds,
    loadedSessionCache,
    skipForgetSessionIds,
    persistSession,
    setSessions,
  ]);

  useEffect(() => {
    if (detachTimer.current != null) return;
    detachTimer.current = window.setTimeout(
      detachIdleSessions,
      SESSION_DETACH_DELAY_MS,
    );
  }, [
    sessions,
    tabs,
    orchestrationRuns,
    keepLoadedIds,
    keptNeeds,
    detachIdleSessions,
  ]);

  useEffect(
    () => () => {
      if (detachTimer.current != null) window.clearTimeout(detachTimer.current);
    },
    [],
  );
}
