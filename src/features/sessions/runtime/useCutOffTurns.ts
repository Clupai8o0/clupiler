import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { useWorkspaceNavigation } from "../../../app/hooks/useWorkspaceNavigation";
import { isLiveHarness } from "../../../integrations/harness";
import { remoteProjectFor } from "../../connections/model/remoteProjects";
import {
  canAutoContinue,
  continuePrompt,
  lastBlockIsInterrupt,
  markTurnCutOff,
} from "../model/inFlight";
import type { Session } from "../model/session";
import { viewsChat } from "../owner/chatOwnership";
import {
  ensureRuntime,
  loadRuntimeState,
  runtimeFor,
  usesSessionRuntime,
  type AppTurnHooks,
} from "./appRuntimes";
import type { Submit } from "./chatTurns";

type UseCutOffTurnsArgs = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  adoptedCutOff: RefObject<Set<string>>;
  continueRefused: RefObject<Set<string>>;
  setQueueDispatchVersion: Dispatch<SetStateAction<number>>;
  workspaceNavigation: ReturnType<typeof useWorkspaceNavigation>;
  submitSession: Submit;
};

export function useCutOffTurns(args: UseCutOffTurnsArgs) {
  const {
    sessions,
    sessionsRef,
    adoptedCutOff,
    continueRefused,
    setQueueDispatchVersion,
    workspaceNavigation,
    submitSession,
  } = args;

  const autoContinueKey = sessions
    .filter(
      (session) =>
        canAutoContinue(session) &&
        isLiveHarness(session.harness) &&
        // The window that runs the chat picks its turn up.
        !viewsChat(session.id) &&
        !adoptedCutOff.current.has(session.id),
    )
    .map((session) => session.id)
    .join("\n");

  useEffect(() => {
    if (!autoContinueKey) return;
    const ids = autoContinueKey.split("\n");
    // Delay past React StrictMode's dev remount so Continue is not claimed
    // against a discarded tree (sessionStorage also survives Vite reloads).
    const timer = window.setTimeout(() => {
      for (const id of ids) {
        const session = sessionsRef.current.find((entry) => entry.id === id);
        if (
          !session ||
          !canAutoContinue(session) ||
          !isLiveHarness(session.harness) ||
          viewsChat(session.id) ||
          adoptedCutOff.current.has(session.id)
        ) {
          continue;
        }
        // A refused Continue, at once or after preparing, must not leave
        // the follow-ups waiting behind it.
        const refused = () => {
          continueRefused.current.add(id);
          setQueueDispatchVersion((value) => value + 1);
          // On the runtime the follow-ups wait behind a restart's hold.
          const runtime = runtimeFor(id);
          if (runtime && runtime.snapshot().phase !== "interrupted") {
            runtime.dispatch({ type: "queue.release", owner: "quit" });
          }
        };
        if (workspaceNavigation.isSwitching(id)) {
          refused();
          continue;
        }
        const result = submitSession(id, continuePrompt(session), [], {
          continuation: true,
        });
        if (result === false) {
          refused();
        } else if (typeof result !== "boolean") {
          void result.then((accepted) => {
            if (!accepted) refused();
          }, refused);
        }
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoContinueKey, submitSession]);
}

type UseRestoreCutOffTurnsArgs = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  runtimeHooks: () => AppTurnHooks;
};

export function useRestoreCutOffTurns(args: UseRestoreCutOffTurnsArgs) {
  const { sessions, sessionsRef, setSessions, runtimeHooks } = args;

  // Bring back each Codex chat's runtime saved before the last quit, so an
  // interrupted turn and its queue show as they were.
  const runtimeRestoreChecked = useRef(new Set<string>());
  useEffect(() => {
    for (const session of sessions) {
      if (runtimeRestoreChecked.current.has(session.id)) continue;
      // Another window's chat is looked at when it becomes this window's.
      if (viewsChat(session.id)) continue;
      runtimeRestoreChecked.current.add(session.id);
      if (
        runtimeFor(session.id) ||
        !usesSessionRuntime(session, !!remoteProjectFor(session.cwd)) ||
        (!loadRuntimeState(session.id) && !session.queuedMessages?.length)
      )
        continue;
      const runtime = ensureRuntime(session, runtimeHooks);
      if (runtime.snapshot().phase !== "interrupted") {
        // No turn was cut off, so the saved follow-ups go on by themselves.
        // (After a cut-off turn they follow the Continue that picks it up.)
        // A turn the window ran itself left no saved state when a quit cut
        // it off, only its note: its Continue goes first too, and its start
        // (or its refusal) frees the follow-ups.
        if (!(canAutoContinue(session) && isLiveHarness(session.harness))) {
          runtime.dispatch({ type: "queue.release", owner: "quit" });
        }
        continue;
      }
      // A normal quit already noted the cut-off turn; a crash or kill did not.
      const compaction = runtime.snapshot().turn?.compaction;
      const next = sessionsRef.current.map((s) =>
        s.id === session.id ? markTurnCutOff(s, compaction) : s,
      );
      sessionsRef.current = next;
      setSessions(next);
      const cut = next.find((s) => s.id === session.id);
      // The quit came before the agent had even started, so no Continue can
      // pick the turn up: the saved follow-ups go on by themselves.
      if (cut && lastBlockIsInterrupt(cut) && !cut.providerSessionId)
        runtime.dispatch({ type: "queue.release", owner: "quit" });
    }
  }, [sessions, runtimeHooks]);

  return { runtimeRestoreChecked };
}
