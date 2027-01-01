import { ask } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, type RefObject } from "react";
import type { HarnessEvent } from "../../../integrations/harness";
import { operatorWorkspaceClient, type OperatorPolicy } from "../../agent-app/model/operatorPolicy";
import { isMonoSession } from "../../monos/model/mono";
import { blockedText, CLIENT_HARNESSES } from "../../orchestration/model/modelRoles";
import { harnessQuotaUntil } from "../../providers/model/autoAccount";
import { registerContinueHost } from "../model/continueHost";
import { CONTINUE_IDLE_TIMEOUT_MS, continueAfterTurn } from "../model/continueTurn";
import { userPausedWindowQueue } from "../model/freshHandoff";
import { isProviderHidden } from "../model/projectProviders";
import type { HarnessId, Session } from "../model/session";
import { viewsChat } from "../owner/chatOwnership";
import { runtimeIdle } from "../runtime/appRuntimes";
import { chatRuntime } from "../runtime/chatTurns";

type UseContinueElsewhereArgs = {
  sessions: Session[];
  sessionsRef: { current: Session[] };
  operatorPolicyRef: RefObject<OperatorPolicy | null>;
  pendingContinue: RefObject<Map<
    string,
    { harness: HarnessId; model: string; stopping?: boolean; queuePaused?: boolean }
  >>;
  continueKeys: RefObject<Map<string, string>>;
  holdQueue: (sessionId: string, owner: "handoff" | "continue", key: string) => void;
  releaseQueue: (sessionId: string, owner: "handoff" | "continue", key: string) => void;
  localCancels: RefObject<Map<string, Promise<void>>>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
  onFreshHandoff: (
    sessionId: string,
    auto?: boolean,
    target?: { harness: HarnessId; model: string; queuePaused?: boolean },
  ) => Promise<void>;
  onStop: (
    sessionId: string,
    managed?: boolean,
  ) => Promise<void> | Promise<void[]> | Promise<[void[], void]> | undefined;
};

export function useContinueElsewhere(args: UseContinueElsewhereArgs) {
  const {
    sessions,
    sessionsRef,
    operatorPolicyRef,
    pendingContinue,
    continueKeys,
    holdQueue,
    releaseQueue,
    localCancels,
    enqueueHarnessEvent,
    flushHarnessEvents,
    onFreshHandoff,
    onStop,
  } = args;
  // A picked harness must still be allowed when the work actually moves.
  // Check client restrictions on both the project and its working copy.
  const continueAllowed = (s: Session, harness: HarnessId) =>
    !isProviderHidden(s.worktreeCwd || s.cwd, harness) &&
    (CLIENT_HARNESSES.includes(harness) ||
      (!!operatorPolicyRef.current &&
        !operatorWorkspaceClient(operatorPolicyRef.current, s.cwd, s.worktreeCwd)));
  // Hold the queue of a chat whose continuation is waiting, so its
  // follow-ups (also ones added later) move with the brief. Taken once per
  // continuation; a user pause beside it stays the user's.
  const holdContinueQueue = useCallback(
    (sessionId: string) => {
      let key = continueKeys.current.get(sessionId);
      if (!key) {
        key = crypto.randomUUID();
        continueKeys.current.set(sessionId, key);
      }
      holdQueue(sessionId, "continue", key);
    },
    [holdQueue],
  );
  // Start the pending continuation only once the old agent is confirmed idle;
  // when it never confirms, ask instead of risking two agents on one copy.
  const runContinue = useCallback(
    (sessionId: string, stop?: () => Promise<unknown>) => {
      // The hold this continuation took, released whatever happens: a
      // started move holds the queue itself, and a declined, walled or failed
      // one gives the queue back.
      const key = continueKeys.current.get(sessionId);
      return continueAfterTurn({
        stop,
        idle: () => {
          const s = sessionsRef.current.find((item) => item.id === sessionId);
          const runtime = s ? chatRuntime(sessionId, s) : undefined;
          // Idle is not enough after a stop fallback: wait for its kill.
          return runtime
            ? runtimeIdle(runtime).then(() => runtime.stopped())
            : (localCancels.current.get(sessionId) ?? Promise.resolve());
        },
        timeoutMs: CONTINUE_IDLE_TIMEOUT_MS,
        confirmStartAnyway: () =>
          ask(
            "The previous agent has not confirmed it stopped, so it may still be writing to the same files. Start the new session anyway?",
            {
              title: "Continue in another harness",
              kind: "warning",
              okLabel: "Start anyway",
              cancelLabel: "Don't continue",
            },
          ),
        onStopFailed: (error) => {
          // Never start a second agent on a working copy whose first one
          // may still be running.
          pendingContinue.current.delete(sessionId);
          enqueueHarnessEvent(sessionId, {
            type: "status",
            text: `Could not stop the turn, so the chat did not continue: ${error instanceof Error ? error.message : String(error)}`,
          });
          flushHarnessEvents();
        },
        start: (startAnyway) => {
          const target = pendingContinue.current.get(sessionId);
          if (!target) return;
          pendingContinue.current.delete(sessionId);
          const now = sessionsRef.current.find((item) => item.id === sessionId);
          if (now && (!now.busy || startAnyway) && continueAllowed(now, target.harness)) {
            void onFreshHandoff(sessionId, false, {
              harness: target.harness,
              model: target.model,
              ...(target.queuePaused !== undefined
                ? { queuePaused: target.queuePaused }
                : {}),
            });
          }
        },
      }).finally(() => {
        // Declined or failed (a started one already took its entry): nothing
        // stays pending.
        pendingContinue.current.delete(sessionId);
        if (key) {
          if (continueKeys.current.get(sessionId) === key) {
            continueKeys.current.delete(sessionId);
          }
          releaseQueue(sessionId, "continue", key);
        }
      });
    },
    [onFreshHandoff, enqueueHarnessEvent, flushHarnessEvents, releaseQueue],
  );
  useEffect(
    () =>
      registerContinueHost({
        // No policy loaded yet: treat it as a client project, as at a limit.
        client: (project, sessionId) => {
          const session = sessionsRef.current.find((item) => item.id === sessionId);
          const root = session?.cwd ?? project;
          return (
            !!root &&
            (!operatorPolicyRef.current ||
              operatorWorkspaceClient(operatorPolicyRef.current, root, session?.worktreeCwd))
          );
        },
        outText: (harness, project) => {
          const until = harnessQuotaUntil(harness, Date.now(), project);
          return until === undefined
            ? undefined
            : blockedText({
                reason: "quota",
                ...(until !== null ? { until } : {}),
              });
        },
        canContinue: (sessionId) => {
          const s = sessionsRef.current.find((item) => item.id === sessionId);
          return (
            !!s &&
            // Another window runs it: what is here is a shell that looks
            // idle, and a continuation from it would work beside that agent.
            !viewsChat(s.id) &&
            !isMonoSession(s.id) &&
            !s.ephemeral &&
            !s.inboxAsk &&
            !s.worktreeRemoved &&
            !s.cwd.startsWith("remote://") &&
            s.blocks.some((block) => block.role === "user" && !block.draft)
          );
        },
        continueTo: (sessionId, harness, model, whenBusy) => {
          const s = sessionsRef.current.find((item) => item.id === sessionId);
          if (!s || viewsChat(sessionId) || !continueAllowed(s, harness)) return;
          // Without a runtime a Stop pauses the queue too: remember whether
          // the user's queue was paused before it.
          const queuePaused = chatRuntime(sessionId, s)
            ? undefined
            : (pendingContinue.current.get(sessionId)?.queuePaused ??
              userPausedWindowQueue(s));
          const paused = queuePaused !== undefined ? { queuePaused } : {};
          // A stop is already under way: only the latest pick goes ahead.
          const waiting = pendingContinue.current.get(sessionId);
          if (waiting?.stopping) {
            pendingContinue.current.set(sessionId, {
              harness,
              model,
              stopping: true,
              ...paused,
            });
            return;
          }
          if (s.busy && whenBusy === "stop") {
            pendingContinue.current.set(sessionId, {
              harness,
              model,
              stopping: true,
              ...paused,
            });
            // Rows queued while the stop lands move too, not run here.
            holdContinueQueue(sessionId);
            void runContinue(sessionId, () => Promise.resolve(onStop(sessionId)));
            return;
          }
          if (s.busy) {
            pendingContinue.current.set(sessionId, { harness, model, ...paused });
            // The queued follow-ups move to the new session with the brief
            // (spec rule 5): the old harness must not run them first.
            holdContinueQueue(sessionId);
            return;
          }
          // Idle, but a stop's kill may still be landing: start only once
          // the old agent is confirmed gone.
          pendingContinue.current.set(sessionId, {
            harness,
            model,
            stopping: true,
            ...paused,
          });
          holdContinueQueue(sessionId);
          void runContinue(sessionId);
        },
      }),
    [onStop, onFreshHandoff, holdContinueQueue, runContinue],
  );
  useEffect(() => {
    for (const [sessionId, target] of pendingContinue.current) {
      const s = sessions.find((item) => item.id === sessionId);
      if (s?.busy && !target.stopping) holdContinueQueue(sessionId);
      if (s?.busy || target.stopping) continue;
      if (!s) {
        pendingContinue.current.delete(sessionId);
        continue;
      }
      // Busy has cleared: still wait for the agent to be confirmed idle.
      pendingContinue.current.set(sessionId, { ...target, stopping: true });
      void runContinue(sessionId);
    }
  }, [sessions, runContinue, holdContinueQueue]);
}
