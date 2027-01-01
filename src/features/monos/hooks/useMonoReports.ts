import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { Block, QueuedMessage, Session } from "../../sessions/model/session";
import { viewsChat } from "../../sessions/owner/chatOwnership";
import { runsInAnotherWindow } from "../../sessions/owner/chatOwnershipTauri";
import { writeInOwner } from "../../sessions/owner/viewedChat";
import { adoptWindowQueue, type AppTurnHooks } from "../../sessions/runtime/appRuntimes";
import { chatRuntime, runtimeEligible } from "../../sessions/runtime/chatTurns";
import { isMonoSession } from "../model/mono";
import {
  enqueueMonoSessionCompletion,
  pinReportLimits,
  MonoSessionCompletionBatches,
} from "../model/monoSessionCompletion";

type UseMonoWritesArgs = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  persistSession: (session: Session | undefined) => void;
};

export function useMonoWrites(args: UseMonoWritesArgs) {
  const { sessionsRef, setSessions, persistSession } = args;

  const decideMonoBlockRef = useRef<
    (
      monoId: string,
      blockId: string,
      decided: "allow" | "deny" | "cancelled",
    ) => void
  >(() => {});
  /** Adds a block to a Mono's chat outside any turn, once no reply is streaming. */
  const appendToMono = (
    monoId: string,
    block: Block,
    then?: (mono: Session) => void,
    attempt = 0,
  ) => {
    const mono = sessionsRef.current.find((session) => session.id === monoId);
    if (!mono || viewsChat(monoId)) {
      return;
    }
    if (mono.busy && attempt < 120) {
      window.setTimeout(
        () => appendToMono(monoId, block, then, attempt + 1),
        5_000,
      );
      return;
    }
    const next: Session = { ...mono, blocks: [...mono.blocks, block] };
    sessionsRef.current = sessionsRef.current.map((session) =>
      session.id === monoId ? next : session,
    );
    setSessions(sessionsRef.current);
    persistSession(next);
    then?.(next);
  };
  const decideMonoBlock = (
    monoId: string,
    blockId: string,
    decided: "allow" | "deny" | "cancelled",
  ) => {
    if (viewsChat(monoId)) {
      return;
    }
    const decide = (session: Session) =>
      session.id === monoId
        ? {
            ...session,
            blocks: session.blocks.map((block) =>
              block.id === blockId && block.approval
                ? { ...block, approval: { ...block.approval, decided } }
                : block,
            ),
          }
        : session;
    sessionsRef.current = sessionsRef.current.map(decide);
    setSessions(sessionsRef.current);
    persistSession(
      sessionsRef.current.find((session) => session.id === monoId),
    );
  };
  decideMonoBlockRef.current = decideMonoBlock;

  return { decideMonoBlockRef, appendToMono, decideMonoBlock };
}

type UseMonoReportsArgs = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  removingSessionIds: RefObject<Set<string>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  unreadOpens: RefObject<Set<string>>;
  runtimeHooks: () => AppTurnHooks;
  turnGen: RefObject<Map<string, number>>;
};

export function useMonoReports(args: UseMonoReportsArgs) {
  const {
    sessions,
    sessionsRef,
    setSessions,
    removingSessionIds,
    ensureOpenSession,
    unreadOpens,
    runtimeHooks,
    turnGen,
  } = args;

  const queueMonoSessionCompletionRef = useRef<
    (
      monoId: string,
      message: QueuedMessage,
      current?: () => QueuedMessage | undefined,
      attempt?: number,
    ) => Promise<void>
  >(async () => undefined);
  const queueMonoSessionCompletion = useCallback(
    async (
      monoId: string,
      message: QueuedMessage,
      current: () => QueuedMessage | undefined = () => message,
      attempt = 0,
    ) => {
      if (!isMonoSession(monoId) || removingSessionIds.current.has(monoId))
        return;
      // The window that runs the Mono's chat queues the report: here it
      // would wait in a copy that is never sent or saved.
      const later = () => {
        if (attempt >= 150) return;
        window.setTimeout(
          () =>
            void queueMonoSessionCompletionRef.current(
              monoId,
              message,
              current,
              attempt + 1,
            ),
          2_000,
        );
      };
      const passOn = async () => {
        const latest = current();
        const where = latest
          ? await writeInOwner(monoId, "onMonoReport", [latest], runsInAnotherWindow)
          : "there";
        if (where === "later") later();
        return where !== "here";
      };
      if (await passOn()) return;
      if (!(await ensureOpenSession(monoId))) {
        // Last run in another window and not read here just now: the chat
        // is there, and the report waits for it.
        if (unreadOpens.current.has(monoId) && !removingSessionIds.current.has(monoId)) later();
        return;
      }
      if (removingSessionIds.current.has(monoId)) return;
      // Another window opened it while it was read here.
      if (viewsChat(monoId) && (await passOn())) return;
      const mono = sessionsRef.current.find((session) => session.id === monoId);
      // The Mono's runtime owns its queue: the report goes in by a command.
      // Only until the runtime of an agent the Mono left is released does
      // the report wait in the chat's own queue, which that runtime's
      // successor takes.
      const runtime =
        mono &&
        (chatRuntime(monoId, mono) ??
          (runtimeEligible(mono)
            ? adoptWindowQueue(mono, runtimeHooks)
            : undefined));
      if (mono && runtime) {
        const latest = current();
        // Already delivered: the turn that took it left its receipt.
        if (latest && !mono.blocks.some((block) => block.appRequestId === latest.id)) {
          runtime.dispatch({
            type: "report",
            message: pinReportLimits(latest, mono),
            atLimit: !!mono.usageLimit,
          });
        }
        return;
      }
      setSessions((previous) => {
        const latest = current();
        return latest
          ? previous.map((session) =>
              session.id === monoId
                ? enqueueMonoSessionCompletion(session, latest)
                : session,
            )
          : previous;
      });
    },
    [ensureOpenSession, runtimeHooks],
  );
  queueMonoSessionCompletionRef.current = queueMonoSessionCompletion;
  const monoCompletionBatches = useRef<MonoSessionCompletionBatches | null>(
    null,
  );
  if (!monoCompletionBatches.current) {
    monoCompletionBatches.current = new MonoSessionCompletionBatches(
      (monoId, message, current) =>
        queueMonoSessionCompletionRef.current(monoId, message, current),
    );
  }
  useEffect(() => {
    monoCompletionBatches.current!.closeInactive(({ monoId, turn }) => {
      const mono = sessionsRef.current.find((session) => session.id === monoId);
      return !!mono?.busy && turnGen.current.get(monoId) === turn;
    });
  }, [sessions]);

  return { queueMonoSessionCompletionRef, monoCompletionBatches };
}
