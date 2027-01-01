import { useCallback, type RefObject } from "react";
import {
  keepHarnessQuestionOpen,
  respondHarnessApproval,
  respondHarnessQuestion,
  type ApprovalDecision,
  type UserQuestionReply,
} from "../../../integrations/harness";
import { remoteSessionActions } from "../../connections/model/remoteSessionActions";
import { isMonoSession } from "../../monos/model/mono";
import { takeRelayedApproval } from "../../monos/model/monoHabits";
import type { Session } from "../model/session";
import { chatRuntime, runsElsewhere } from "../runtime/chatTurns";

type UseChatAnswersArgs = {
  sessionsRef: RefObject<Session[]>;
  decideMonoBlockRef: RefObject<
    (monoId: string, blockId: string, decided: "allow" | "deny" | "cancelled") => void
  >;
};

export function useChatAnswers(args: UseChatAnswersArgs) {
  const { sessionsRef, decideMonoBlockRef } = args;

  const onApproval = useCallback(
    (sessionId: string, requestId: number, decision: ApprovalDecision) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session || session.worktreeRemoved) return;
      // An approval a habit's hidden run asked for, put to the user in the
      // Mono's chat: answer the run, and settle the question in the chat.
      if (isMonoSession(sessionId)) {
        const asked = session.blocks.find(
          (block) => block.monoHabit && block.approval?.requestId === requestId,
        );
        if (asked) {
          const relay = takeRelayedApproval(sessionId, requestId);
          const run = relay
            ? sessionsRef.current.find((s) => s.id === relay.runId)
            : undefined;
          if (relay && run)
            respondHarnessApproval(
              run.harness,
              run.id,
              relay.requestId,
              decision,
            );
          decideMonoBlockRef.current(
            sessionId,
            asked.id,
            relay && run
              ? decision === "deny"
                ? "deny"
                : "allow"
              : "cancelled",
          );
          return;
        }
      }
      if (runsElsewhere(session)) {
        remoteSessionActions(sessionId)?.approve(requestId, decision);
        return;
      }
      // The runtime passes the answer on once, and only for its live turn.
      const runtime = chatRuntime(sessionId, session);
      if (runtime) {
        runtime.dispatch({ type: "approve", requestId, decision });
        return;
      }
      respondHarnessApproval(session.harness, sessionId, requestId, decision);
    },
    [],
  );

  const onQuestionReply = useCallback(
    (sessionId: string, requestId: number, reply: UserQuestionReply) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session || session.worktreeRemoved) return;
      if (runsElsewhere(session)) {
        remoteSessionActions(sessionId)?.answer(requestId, reply);
        return;
      }
      const runtime = chatRuntime(sessionId, session);
      if (runtime) {
        // A no goes back to a window that passed the answer on: the question
        // was answered or cancelled meanwhile, and words typed there are kept.
        return runtime.dispatch({ type: "answer", requestId, reply }).accepted;
      }
      respondHarnessQuestion(session.harness, sessionId, requestId, reply);
    },
    [],
  );

  return { onApproval, onQuestionReply };
}

type UseQuestionInteractionArgs = {
  sessionsRef: RefObject<Session[]>;
};

export function useQuestionInteraction(args: UseQuestionInteractionArgs) {
  const { sessionsRef } = args;

  const onQuestionInteraction = useCallback(
    (sessionId: string, requestId: number) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (session && runsElsewhere(session)) return;
      if (session && !session.worktreeRemoved)
        keepHarnessQuestionOpen(session.harness, sessionId, requestId);
    },
    [],
  );

  return { onQuestionInteraction };
}
