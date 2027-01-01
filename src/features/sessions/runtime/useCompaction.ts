import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import { updateSessionState } from "../../../app/model/sessionState";
import {
  applyHarnessEvent,
  canCompactHarnessContext,
  compactHarnessContext,
  type HarnessEvent,
} from "../../../integrations/harness";
import { remoteSessionActions } from "../../connections/model/remoteSessionActions";
import { forgetHtmlPreviewRules } from "../../files/model/htmlPreviewRules";
import { isMonoSession } from "../../monos/model/mono";
import { isPastMonoChat } from "../../monos/model/monoPastChats";
import { orchestrator } from "../../orchestration/model/orchestration";
import { accountStartError } from "../../providers/model/autoAccount";
import {
  selectedProviderAccountId,
  supportsProviderAccounts,
} from "../../providers/model/providerAccounts";
import { isAddedHarness } from "../model/addedAgents";
import { operatorEnabledInThread } from "../model/operatorCommand";
import { harnessTitle, sessionWorkCwd, type Block, type Session } from "../model/session";
import { runsElsewhere } from "./chatTurns";
import type { PortTurnResult, SessionRuntime, TurnSink } from "./runtimeTypes";

type UseCompactionArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  turnGen: RefObject<Map<string, number>>;
  enqueueHarnessEvent: (sessionId: string, event: HarnessEvent) => void;
  enqueueTurnEvent: (started: Session, event: HarnessEvent) => void;
  flushHarnessEvents: () => void;
  queueRuntime: (sessionId: string) => SessionRuntime | undefined;
};

export function useCompaction(args: UseCompactionArgs) {
  const {
    sessionsRef,
    setSessions,
    turnGen,
    enqueueHarnessEvent,
    enqueueTurnEvent,
    flushHarnessEvents,
    queueRuntime,
  } = args;

  const compactTurn = useCallback(
    async (sessionId: string, sink?: TurnSink): Promise<PortTurnResult> => {
      const current = sessionsRef.current.find((s) => s.id === sessionId);
      if (!current) return { status: "interrupted" };
      const providerAccountId = supportsProviderAccounts(current.harness)
        ? (current.providerAccountId ??
          selectedProviderAccountId(current.harness, current.cwd))
        : undefined;
      const accountError =
        supportsProviderAccounts(current.harness) && providerAccountId
          ? accountStartError(current.harness, providerAccountId, current.cwd)
          : undefined;
      if (accountError) {
        enqueueHarnessEvent(sessionId, { type: "session.error", message: accountError });
        flushHarnessEvents();
        return { status: "failed", error: accountError };
      }

      const gen = (turnGen.current.get(sessionId) ?? 0) + 1;
      turnGen.current.set(sessionId, gen);
      const isCurrent = () => turnGen.current.get(sessionId) === gen;
      const workCwd = sessionWorkCwd(current);
      const started = sessionsRef.current.map((session) =>
        session.id === sessionId
          ? applyHarnessEvent(
              { ...session, busy: true },
              { type: "status", text: "Compacting context…" },
            )
          : session,
      );
      sessionsRef.current = started;
      setSessions(started);

      let failure: string | undefined;
      try {
        sink?.accepted();
        await compactHarnessContext({
          harness: current.harness,
          sessionId,
          cwd: workCwd,
          model: current.model,
          modelSettings: current.modelSettings,
          providerAccountId,
          runtimeMode: current.runtimeMode,
          ephemeral: current.ephemeral === true,
          codexStore:
            isMonoSession(sessionId) || isPastMonoChat(sessionId)
              ? "mono"
              : undefined,
          controlsAgents:
            !isAddedHarness(current.harness) &&
            (isMonoSession(sessionId) ||
              operatorEnabledInThread(current.blocks) ||
              orchestrator.run(sessionId)?.status === "active"),
          canStart: isCurrent,
          waitForTerminal: !!sink,
          onEvent: (event) => {
            if (!isCurrent()) return;
            sink?.event(event);
            // An error row clears busy. Wait for the provider to finish first.
            if (event.type === "session.error") {
              failure = event.message;
              return;
            }
            enqueueTurnEvent(current, event);
          },
        });
        if (!isCurrent()) return { status: "interrupted" };
        if (failure !== undefined) throw new Error(failure);
        enqueueHarnessEvent(sessionId, {
          type: "status",
          text: "Compacted context",
        });
        forgetHtmlPreviewRules(sessionId);
        return { status: "completed" };
      } catch (error: unknown) {
        if (!isCurrent()) return { status: "interrupted" };
        const message =
          failure ??
          (error instanceof Error
            ? error.message
            : `${current.harness} could not compact this context`);
        enqueueHarnessEvent(sessionId, { type: "session.error", message });
        return { status: "failed", error: message };
      } finally {
        // Finish the transcript before settlement can start a queued send.
        if (isCurrent()) flushHarnessEvents();
        if (!sink && isCurrent()) {
          const finished = sessionsRef.current.map((session) =>
            session.id === sessionId ? { ...session, busy: false } : session,
          );
          sessionsRef.current = finished;
          setSessions(finished);
        }
      }
    },
    [enqueueHarnessEvent, enqueueTurnEvent, flushHarnessEvents],
  );

  const onCompactContext = useCallback(
    (sessionId: string) => {
      const current = sessionsRef.current.find(
        (session) => session.id === sessionId,
      );
      if (current && runsElsewhere(current))
        return remoteSessionActions(sessionId)?.compact() ?? false;
      if (!current || current.busy || current.worktreeRemoved) return false;
      if (!canCompactHarnessContext(current.harness)) {
        // No turn failed, so this notice must not pause an existing queue.
        const error: Block = {
          id: crypto.randomUUID(),
          role: "system",
          notice: "error",
          text: `${harnessTitle(current.harness)} does not support manual context compaction.`,
        };
        updateSessionState(sessionsRef, setSessions, (prev) =>
          prev.map((s) => s.id === sessionId ? { ...s, blocks: [...s.blocks, error] } : s),
        );
        return true;
      }
      const runtime = queueRuntime(sessionId);
      return !!runtime?.dispatch({ type: "compact" }).accepted;
    },
    [queueRuntime],
  );

  return { compactTurn, onCompactContext };
}
