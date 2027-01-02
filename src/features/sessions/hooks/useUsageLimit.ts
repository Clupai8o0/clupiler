import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { HarnessEventQueue } from "../../../app/model/harnessFlush";
import { updateSessionState } from "../../../app/model/sessionState";
import { transferHarnessSessionAccount } from "../../../integrations/harness";
import { isMonoSession } from "../../monos/model/mono";
import { accountStartError } from "../../providers/model/autoAccount";
import { recordHarnessLimit } from "../../providers/model/harnessUsage";
import { sameProviderAccountId, supportsProviderAccounts } from "../../providers/model/providerAccounts";
import { exhaustedWindowResetAt } from "../../providers/model/rateLimits";
import { fetchClaudeRateLimits, fetchCodexRateLimits } from "../../providers/model/rateLimitsFetch";
import { waitUntilIdle } from "../../source-control/model/waitUntilIdle";
import type { WorkspaceTab } from "../../workspace/model/layout";
import { createArmedResumeStore } from "../data/armedResumes";
import { peekSession } from "../data/sessionStore";
import { continueElsewhereAuto, saveAutoHandoffTried } from "../model/continueElsewhere";
import { freshHandoffIntent, limitHoldsTurn, userPausedWindowQueue } from "../model/freshHandoff";
import { CONTINUE_PROMPT } from "../model/inFlight";
import { sessionWorkCwd, type Session, type UsageLimit } from "../model/session";
import {
  USAGE_LIMIT_RESUME_GRACE_MS,
  plausibleResetAt,
  usageLimitResumeDue,
  usageResetLookups,
  withResumeChoice,
  withUsageLimitAccount,
} from "../model/usageLimit";
import {
  ARMED_RESUMES_KEY,
  ARMED_RESUME_HEAD_START_MS,
  ARMED_RESUME_RETRY_MS,
  armedChatGone,
  dueArmedResumes,
  nextArmedCheck,
} from "../model/usageLimitResume";
import { viewsChat } from "../owner/chatOwnership";
import { runtimeFor } from "../runtime/appRuntimes";
import { chatRuntime, type Submit } from "../runtime/chatTurns";
import type { SessionRuntime } from "../runtime/runtimeTypes";

type UseUsageLimitStateArgs = {
  sessions: Session[];
};

export function useUsageLimitState(args: UseUsageLimitStateArgs) {
  const { sessions } = args;

  const mobileUsageActions = useRef<{ resume: (id: string) => Promise<boolean>; automatic: (id: string, enabled: boolean) => void } | null>(null);
  const mobileUsagePending = useRef(new Set<string>());
  const usageResumingRef = useRef(new Set<string>());
  const loadingResumes = useRef(new Set<string>());
  const recoveredLimits = useRef(new WeakSet<UsageLimit>());
  const [armedResumes] = useState(createArmedResumeStore);

  // Slot 11c: remember when each harness last hit a usage limit, for meters
  // that have no usage source ("last limit 5m ago").
  const previouslyUnlimited = useRef(new Set<string>());
  useEffect(() => {
    // Restoring a saved notice is not another encounter with the limit.
    const unlimited = new Set<string>();
    for (const session of sessions) {
      if (!session.usageLimit) {
        unlimited.add(session.id);
      } else if (previouslyUnlimited.current.has(session.id)) {
        recordHarnessLimit(session.harness);
      }
    }
    previouslyUnlimited.current = unlimited;
  }, [sessions]);

  return {
    mobileUsageActions,
    mobileUsagePending,
    usageResumingRef,
    loadingResumes,
    recoveredLimits,
    armedResumes,
  };
}

type UseUsageLimitQueueArgs = {
  moveHolds: RefObject<Set<string>>;
};

export function useUsageLimitQueue(args: UseUsageLimitQueueArgs) {
  const { moveHolds } = args;

  const queuePausedByUser = useCallback((session: Session) => {
    if (moveHolds.current.has(session.id)) return false;
    const runtime = runtimeFor(session.id);
    // The window's queue: a usage limit's pause is not the user's.
    if (!runtime) return userPausedWindowQueue(session);
    // A refused steer has a hold of its own, which no move lets go.
    return runtime
      .snapshot()
      .holds.some(
        (hold) =>
          (hold.owner === "stop" || hold.owner === "user") &&
          !hold.key.startsWith("refused:"),
      );
  }, []);
  const usageLimitAccountChangeRef = useRef<
    ((sessionId: string, accountId: string) => Promise<void>) | null
  >(null);

  return { queuePausedByUser, usageLimitAccountChangeRef };
}

type UseUsageLimitNoticeArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function useUsageLimitNotice(args: UseUsageLimitNoticeArgs) {
  const { sessionsRef, setSessions } = args;

  const onUsageLimitDismiss = useCallback((sessionId: string) => {
    updateSessionState(sessionsRef, setSessions, (prev) =>
      prev.map((session) =>
        session.id === sessionId && session.usageLimit
          ? { ...session, usageLimit: undefined }
          : session,
      ),
    );
  }, []);

  const onUsageLimitResumeAtReset = useCallback(
    (sessionId: string, enabled: boolean) => {
      updateSessionState(sessionsRef, setSessions, (prev) =>
        prev.map((session) =>
          session.id === sessionId && session.usageLimit
            ? {
                ...session,
                usageLimit: withResumeChoice(session.usageLimit, enabled),
              }
            : session,
        ),
      );
    },
    [],
  );

  return { onUsageLimitDismiss, onUsageLimitResumeAtReset };
}

type UseUsageLimitArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  openSessionIds: (tabs: WorkspaceTab[]) => Set<string>;
  handoffStarting: RefObject<Map<string, Promise<void>>>;
  armedResumes: ReturnType<typeof createArmedResumeStore>;
  recoveredLimits: RefObject<WeakSet<UsageLimit>>;
  queueRuntime: (sessionId: string) => SessionRuntime | undefined;
  onUsageLimitDismiss: (sessionId: string) => void;
  onUsageLimitResumeAtReset: (sessionId: string, enabled: boolean) => void;
  submitSession: Submit;
  mobileUsageActions: RefObject<{
    resume: (id: string) => Promise<boolean>;
    automatic: (id: string, enabled: boolean) => void;
  } | null>;
  late: () => { autoHandoffTried: RefObject<Set<string>> };
};

export function useUsageLimit(args: UseUsageLimitArgs) {
  const {
    sessionsRef,
    setSessions,
    tabsRef,
    openSessionIds,
    handoffStarting,
    armedResumes,
    recoveredLimits,
    queueRuntime,
    onUsageLimitDismiss,
    onUsageLimitResumeAtReset,
    submitSession,
    mobileUsageActions,
    late,
  } = args;

  const onUsageLimitResume = useCallback(
    async (sessionId: string): Promise<boolean> => {
      const session = sessionsRef.current.find((entry) => entry.id === sessionId);
      if (!session?.usageLimit || session.busy) return false;
      const mono = isMonoSession(sessionId);
      const stillLimited = () => {
        const latest = sessionsRef.current.find((entry) => entry.id === sessionId);
        return !latest?.busy && latest?.usageLimit === session.usageLimit;
      };
      try {
        // During a handoff or pending steer submitSession only confirms
        // enqueueing. Wait before claiming the reset so we see a rejection.
        const handoff = handoffStarting.current.get(sessionId);
        if (handoff) {
          await handoff;
          if (!stillLimited()) return false;
        }
        const runtime = chatRuntime(sessionId, session);
        if (runtime?.snapshot().steeringIds.length) {
          await runtime.stopped();
          if (!stillLimited()) return false;
        }
        // A manual Resume and another window's timer can race for the same reset.
        const { resumeAtReset, resetsAt } = session.usageLimit;
        if (resumeAtReset && resetsAt != null) {
          const taken = await armedResumes.take(sessionId, resetsAt, stillLimited);
          const recovered = recoveredLimits.current.delete(session.usageLimit);
          if (!taken) {
            // Another window continued this chat. Don't save our stale copy at quit.
            if (recovered && stillLimited() && !openSessionIds(tabsRef.current).has(sessionId)) {
              armedResumes.forget(sessionId);
              updateSessionState(sessionsRef, setSessions, (prev) => prev.filter((s) => s.id !== sessionId));
            }
            // An open copy is left exactly as it is. Changing it would save
            // this stale copy over the continued chat.
            return false;
          }
        }
        // A queue the window kept is taken over while the limit still
        // shows, so its pause is the limit's and goes when the turn starts.
        queueRuntime(sessionId);
        onUsageLimitDismiss(sessionId);
        if (await submitSession(sessionId, CONTINUE_PROMPT, [], {
          continuation: true,
          resumeFromLimit: true,
          intent: freshHandoffIntent(session),
        })) return true;
      } catch { /* The submission path reports its desktop error. */ }
      // A rejected continuation previously cleared the limit entirely. Keep
      // that one-attempt behavior for either kind of schedule: no automatic
      // handoff after a failed resume, just a manual retry notice.
      if (!mono && session.usageLimit.resumeAtReset && continueElsewhereAuto()) {
        late().autoHandoffTried.current.add(sessionId);
        saveAutoHandoffTried(late().autoHandoffTried.current);
      }
      updateSessionState(sessionsRef, setSessions, (prev) => prev.map((entry) =>
        entry.id === sessionId && !entry.busy && (!entry.usageLimit || entry.usageLimit === session.usageLimit)
          ? { ...entry, usageLimit: withResumeChoice(session.usageLimit!, false) } : entry));
      return false;
    },
    [armedResumes, submitSession, onUsageLimitDismiss, queueRuntime],
  );

  mobileUsageActions.current = { resume: onUsageLimitResume, automatic: onUsageLimitResumeAtReset };

  const usageLimitSwitching = useRef(new Set<string>());

  return { onUsageLimitResume, usageLimitSwitching };
}

type UseStopLimitedTurnArgs = {
  sessionsRef: RefObject<Session[]>;
  queuePausedByUser: (session: Session) => boolean;
  movingChats: RefObject<Set<string>>;
  stoppingToMove: RefObject<boolean>;
  onStopRef: RefObject<((sessionId: string, managed?: boolean) => unknown) | null>;
  moveHolds: RefObject<Set<string>>;
};

export function useStopLimitedTurn(args: UseStopLimitedTurnArgs) {
  const {
    sessionsRef,
    queuePausedByUser,
    movingChats,
    stoppingToMove,
    onStopRef,
    moveHolds,
  } = args;

  /**
   * End the turn a background job woke in a chat at its limit, so the chat can
   * move. Managed: a lead's workers keep running, as when the chat is idle.
   */
  const stopLimitedTurn = useCallback(async (sessionId: string): Promise<Session | null> => {
    const find = () => sessionsRef.current.find((entry) => entry.id === sessionId);
    const pausedByUser = queuePausedByUser(find()!);
    movingChats.current.add(sessionId);
    try {
      stoppingToMove.current = true;
      let stopping: unknown;
      try {
        stopping = onStopRef.current?.(sessionId, true);
      } finally {
        stoppingToMove.current = false;
      }
      // Kept if the move fails after this, so the next try knows whose pause it is.
      if (!pausedByUser) moveHolds.current.add(sessionId);
      await stopping;
      await waitUntilIdle(
        () => {
          const session = find();
          return session && !!(session.busy || session.runtimeBusy);
        },
        {
          intervalMs: 50,
          timeoutMs: 20_000,
          timeoutError: "The turn did not stop. Stop it, then try again.",
        },
      );
      return movingChats.current.has(sessionId) ? find()! : null;
    } finally {
      movingChats.current.delete(sessionId);
    }
  }, [queuePausedByUser]);

  return { stopLimitedTurn };
}

type UseUsageLimitEffectsArgs = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  usageLimitSwitching: RefObject<Set<string>>;
  enqueueHarnessEvent: HarnessEventQueue["enqueue"];
  flushHarnessEvents: HarnessEventQueue["flush"];
  queuePausedByUser: (session: Session) => boolean;
  stopLimitedTurn: (sessionId: string) => Promise<Session | null>;
  moveHolds: RefObject<Set<string>>;
  onUsageLimitResume: (sessionId: string) => Promise<boolean>;
  usageLimitAccountChangeRef: RefObject<((sessionId: string, accountId: string) => Promise<void>) | null>;
  armedResumes: ReturnType<typeof createArmedResumeStore>;
  loadingResumes: RefObject<Set<string>>;
  loadedSessionCache: RefObject<Map<string, Session>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  openingSessionIds: RefObject<Set<string>>;
  recoveredLimits: RefObject<WeakSet<UsageLimit>>;
  usageResumingRef: RefObject<Set<string>>;
};

export function useUsageLimitEffects(args: UseUsageLimitEffectsArgs) {
  const {
    sessions,
    sessionsRef,
    setSessions,
    usageLimitSwitching,
    enqueueHarnessEvent,
    flushHarnessEvents,
    queuePausedByUser,
    stopLimitedTurn,
    moveHolds,
    onUsageLimitResume,
    usageLimitAccountChangeRef,
    armedResumes,
    loadingResumes,
    loadedSessionCache,
    ensureOpenSession,
    openingSessionIds,
    recoveredLimits,
    usageResumingRef,
  } = args;

  const onUsageLimitAccountChange = useCallback(
    async (sessionId: string, accountId: string) => {
      let session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (
        !session?.usageLimit ||
        (session.busy && !limitHoldsTurn(session)) ||
        !supportsProviderAccounts(session.harness) ||
        sameProviderAccountId(session.providerAccountId, accountId) ||
        usageLimitSwitching.current.has(sessionId)
      )
        return;
      // Check before copying the native transcript, even if resume would refuse it.
      const accountError = accountStartError(session.harness, accountId, session.cwd);
      if (accountError) {
        enqueueHarnessEvent(sessionId, { type: "status", text: accountError });
        flushHarnessEvents();
        return;
      }
      // Moving the chat restarts its process, which would end its background
      // jobs. Never do that silently: the user stops them first or waits.
      const refusedForJobs = ({ jobs: { length: jobs } = [] }: Session) => {
        if (jobs === 0) return false;
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text: `Switching accounts would stop ${jobs === 1 ? "the background job" : `${jobs} background jobs`}. Stop ${jobs === 1 ? "it" : "them"} first, or switch once ${jobs === 1 ? "it ends" : "they end"}.`,
        });
        flushHarnessEvents();
        return true;
      };
      if (refusedForJobs(session)) return;
      // A pause the user chose stays. The limit's own, or this move's stop,
      // ends with the continue.
      const pausedByUser = queuePausedByUser(session);
      if (limitHoldsTurn(session)) {
        usageLimitSwitching.current.add(sessionId);
        try {
          const stopped = await stopLimitedTurn(sessionId);
          // The user pressed Stop meanwhile: the chat stays where it is.
          if (!stopped) return;
          session = stopped;
        } catch (error) {
          enqueueHarnessEvent(sessionId, {
            type: "status",
            text: `Could not switch accounts: ${error instanceof Error ? error.message : String(error)}`,
          });
          flushHarnessEvents();
          return;
        } finally {
          usageLimitSwitching.current.delete(sessionId);
        }
        // The user moved on, or the turn started a job while it was stopping.
        if (!session.usageLimit || refusedForJobs(session)) return;
      }
      const mono = isMonoSession(sessionId);
      // Copy the native transcript so the other account resumes the very same
      // provider session. Mono Codex threads live in a private store instead.
      let carried = false;
      if (
        session.providerSessionId &&
        (session.harness === "claude" ||
          (session.harness === "codex" && !mono))
      ) {
        usageLimitSwitching.current.add(sessionId);
        try {
          await transferHarnessSessionAccount({
            harness: session.harness,
            threadId: sessionId,
            providerSessionId: session.providerSessionId,
            cwd: sessionWorkCwd(session),
            fromAccountId: session.providerAccountId,
            toAccountId: accountId,
            blocks: session.blocks,
          });
          carried = true;
        } catch (error) {
          console.warn(
            "Could not carry the conversation to the other account; continuing from a handoff",
            error,
          );
        } finally {
          usageLimitSwitching.current.delete(sessionId);
        }
        const latest = sessionsRef.current.find(
          (entry) => entry.id === sessionId,
        );
        // The user moved on while the transcript was copied.
        if (
          !latest?.usageLimit ||
          latest.busy ||
          latest.providerSessionId !== session.providerSessionId ||
          !sameProviderAccountId(
            latest.providerAccountId,
            session.providerAccountId,
          )
        )
          return;
      }
      updateSessionState(sessionsRef, setSessions, (sessions) =>
        sessions.map((entry) =>
          entry.id === sessionId
            ? withUsageLimitAccount(entry, accountId, carried)
            : entry,
        ),
      );
      if (!pausedByUser) moveHolds.current.add(sessionId);
      onUsageLimitResume(sessionId);
    },
    [enqueueHarnessEvent, flushHarnessEvents, onUsageLimitResume, queuePausedByUser, stopLimitedTurn],
  );
  usageLimitAccountChangeRef.current = onUsageLimitAccountChange;

  const [usageLimitTick, setUsageLimitTick] = useState(0);
  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key !== ARMED_RESUMES_KEY) return;
      // A chat another window runs is that window's to arm: the shell kept
      // here has no limit, and would read as "not waiting any more".
      armedResumes.refresh(
        sessionsRef.current.filter((session) => !viewsChat(session.id)),
        loadingResumes.current,
      );
      setUsageLimitTick((tick) => tick + 1);
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [armedResumes]);
  useEffect(() => {
    const now = Date.now();
    const timers: number[] = [];
    const scheduled = new Set<string>();
    let nextCheck = Number.POSITIVE_INFINITY;
    const armed = armedResumes.sync(
      sessions.filter((session) => !viewsChat(session.id)),
    );
    // Only the main window recovers chats outside its workspace. Loading
    // adds no tab, and the chat's own saved limit decides whether to send.
    if (Object.keys(armed).length && getCurrentWindow().label === "main") {
      const loaded = new Set(sessions.map((session) => session.id));
      for (const id of loadingResumes.current) loaded.add(id);
      // A window that has the chat loaded continues it there, in view. Its
      // head start keeps this one from loading the chat unseen at the same moment.
      const recoverAt = now - ARMED_RESUME_HEAD_START_MS;
      for (const id of dueArmedResumes(armed, loaded, recoverAt)) {
        loaded.add(id);
        loadingResumes.current.add(id);
        // A different window may have armed the chat after we cached it.
        loadedSessionCache.current.delete(id);
        void ensureOpenSession(id).catch(() => null).then(async (chat) => {
          openingSessionIds.current.delete(id);
          if (!chat && !(await armedChatGone(() => peekSession(id)))) {
            // The read failed but the chat is still saved. It stays counted
            // as loading, so it is not retried on every change, until then.
            window.setTimeout(() => {
              loadingResumes.current.delete(id);
              setUsageLimitTick((tick) => tick + 1);
            }, ARMED_RESUME_RETRY_MS);
            return;
          }
          loadingResumes.current.delete(id);
          if (!chat) armedResumes.forget(id);
          else if (chat.usageLimit?.resumeAtReset) recoveredLimits.current.add(chat.usageLimit);
        });
      }
      nextCheck = nextArmedCheck(armed, loaded, recoverAt) ?? nextCheck;
    }
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit?.resumeAtReset || limit.resetsAt == null) continue;
      // An error's estimate can arrive before the provider's answer.
      // The lookup publishes a fresh snapshot on both success and failure.
      if (usageResetLookups.get(limit)?.pending) continue;
      if (!usageLimitResumeDue(session, now)) {
        nextCheck = Math.min(
          nextCheck,
          limit.resetsAt + USAGE_LIMIT_RESUME_GRACE_MS - now,
        );
        continue;
      }
      if (usageResumingRef.current.has(session.id)) continue;
      usageResumingRef.current.add(session.id);
      scheduled.add(session.id);
      timers.push(
        window.setTimeout(() => {
          usageResumingRef.current.delete(session.id);
          const latest = sessionsRef.current.find(
            (entry) => entry.id === session.id,
          );
          if (latest && usageLimitResumeDue(latest, Date.now())) {
            void onUsageLimitResume(session.id);
          }
        }, 0),
      );
    }
    if (Number.isFinite(nextCheck)) {
      // Re-check every minute at most: timers drift while the machine sleeps.
      timers.push(
        window.setTimeout(
          () => setUsageLimitTick((tick) => tick + 1),
          Math.max(1_000, Math.min(nextCheck, 60_000)),
        ),
      );
    }
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      for (const id of scheduled) usageResumingRef.current.delete(id);
    };
  }, [armedResumes, ensureOpenSession, onUsageLimitResume, sessions, usageLimitTick]);

  // The stream does not always say when the limit resets; ask the provider.
  useEffect(() => {
    for (const session of sessions) {
      const limit = session.usageLimit;
      if (!limit || limit.resetsAt != null) continue;
      if (usageResetLookups.has(limit)) continue;
      const fetchLimits =
        session.harness === "claude"
          ? fetchClaudeRateLimits
          : session.harness === "codex"
            ? fetchCodexRateLimits
            : undefined;
      if (!fetchLimits) continue;
      const lookup = { pending: true };
      usageResetLookups.set(limit, lookup);
      const finish = (resetsAt: number | null) => {
        lookup.pending = false;
        // Publish a fresh snapshot even without a time so idle detach can
        // release a closed chat that was waiting for this request.
        setSessions((prev) => prev.map((entry) => {
          const current = entry.usageLimit;
          if (entry.id !== session.id || !current || usageResetLookups.get(current) !== lookup) return entry;
          // A plain error might have supplied an estimate while we waited.
          if (!plausibleResetAt(resetsAt) || (current.resetsAt ?? 0) >= resetsAt) return entry;
          return { ...entry, usageLimit: { ...current, resetsAt } };
        }));
      };
      void fetchLimits(session.providerAccountId).then(
        (limits) => finish(exhaustedWindowResetAt(limits)),
        () => finish(null),
      );
    }
  }, [sessions]);

  return { onUsageLimitAccountChange };
}
