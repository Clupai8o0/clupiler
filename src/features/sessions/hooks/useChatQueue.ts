import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { isLiveHarness } from "../../../integrations/harness";
import { LATE_ANSWER, NO_OWNER_COPY, sendPhoneMessageToOwner } from "../../mobile/model/phoneChat";
import { isMonoSession } from "../../monos/model/mono";
import { windowQueueError } from "../../phoneHub/model/phoneHub";
import type { QueueCommand } from "../../phoneHub/model/publisher";
import { isRemoteProjectPath } from "../../projects/model/recents";
import { canAutoContinue } from "../model/inFlight";
import { canDispatchQueuedHead, pausedForRowErrors, queuedHead } from "../model/messageQueue";
import { reduceHolds } from "../model/queueHolds";
import type { Session } from "../model/session";
import type { SessionStateStore } from "../model/sessionStateStore";
import { viewsChat } from "../owner/chatOwnership";
import { chatAsRun, chatWrite, tookRequest } from "../owner/chatWrite";
import type { RelayedHandler } from "../owner/viewedChat";
import { adoptWindowQueue, runtimeFor, type AppTurnHooks } from "../runtime/appRuntimes";
import { chatRuntime, runtimeEligible, type Submit, type SubmitOptions } from "../runtime/chatTurns";
import type { SessionRuntime } from "../runtime/runtimeTypes";

type UseChatQueueArgs = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  sessionState: SessionStateStore;
  queueDispatchVersion: number;
  continueRefused: RefObject<Set<string>>;
  mergingBack: RefObject<Set<string>>;
  runtimeHooks: () => AppTurnHooks;
  runtimeSubmitOptions: RefObject<Map<string, SubmitOptions>>;
  submitUserMessage: Submit;
};

export function useChatQueue(args: UseChatQueueArgs) {
  const {
    sessions,
    sessionsRef,
    setSessions,
    sessionState,
    queueDispatchVersion,
    continueRefused,
    mergingBack,
    runtimeHooks,
    runtimeSubmitOptions,
    submitUserMessage,
  } = args;

  const repairedIdleQueues = useRef(new Set<string>());

  useEffect(() => {
    const timers: number[] = [];
    for (const session of sessions) {
      const next = queuedHead(session);
      // Repairing a refused message from the phone isn't a request to start a turn.
      if (session.busy || !next || session.sendingQueuedMessageId || session.queueStatus !== "active") {
        repairedIdleQueues.current.delete(session.id);
      } else if (repairedIdleQueues.current.has(session.id)) {
        continue;
      }
      if (!session.queuedMessages?.length || session.sendingQueuedMessageId) continue;
      // The session's runtime sends its own queue, and so does the host of a
      // chat it runs: sending here as well would run the message twice.
      if (chatRuntime(session.id, session) || isRemoteProjectPath(session.cwd) || viewsChat(session.id)) continue;
      // A chat cut off by a quit picks its turn up first (auto-continue
      // below); its follow-ups go after that.
      if (
        canAutoContinue(session) &&
        isLiveHarness(session.harness) &&
        !continueRefused.current.has(session.id)
      ) {
        continue;
      }

      if (!session.busy && session.queueStatus === "resuming") {
        setSessions((prev) =>
          prev.map((entry) =>
            entry.id === session.id
              ? { ...entry, queueStatus: queuedHead(entry) ? "active" : "paused" }
              : entry,
          ),
        );
        continue;
      }
      // A queue the window kept (taken from the runtime of an agent the chat
      // left) goes to the chat's own runtime, which sends it.
      // Nothing starts by itself in a folder that is being merged back.
      if (mergingBack.current.has(session.id)) continue;
      if (
        runtimeEligible(session) &&
        !runtimeFor(session.id) &&
        canDispatchQueuedHead(session)
      ) {
        const id = session.id;
        // After this commit's later effects: a turn that stopped to ask for
        // more effort is sent on first, and the follow-ups go behind it.
        timers.push(
          window.setTimeout(() => {
            const latest = sessionsRef.current.find((entry) => entry.id === id);
            if (
              latest &&
              runtimeEligible(latest) &&
              !runtimeFor(id) &&
              !mergingBack.current.has(id) &&
              canDispatchQueuedHead(latest)
            ) {
              adoptWindowQueue(latest, runtimeHooks);
            }
          }, 0),
        );
      }
    }
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [sessions, queueDispatchVersion]);

  const queueRuntime = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      const existing = chatRuntime(sessionId, session);
      if (existing) return existing;
      // None only until the runtime of an agent the chat left is released.
      if (!session || !runtimeEligible(session)) return undefined;
      // During a merge back the queue's buttons still work on the real
      // queue; it is released once the merge is over.
      return adoptWindowQueue(session, runtimeHooks, !mergingBack.current.has(sessionId));
    },
    [runtimeHooks],
  );

  const onMoveQueuedMessage = useCallback(
    (sessionId: string, messageId: string, index: number | "up") => {
      const runtime = queueRuntime(sessionId);
      return !!runtime?.dispatch({ type: "queue.move", id: messageId, index }).accepted;
    },
    [queueRuntime],
  );

  const onRuntimeQueueRemoved = useCallback((messageId: string) => {
    const options = runtimeSubmitOptions.current.get(messageId);
    runtimeSubmitOptions.current.delete(messageId);
    options?.onSettled?.({ status: "cancelled", text: "" });
  }, []);

  const onDeleteQueuedMessage = useCallback(
    (sessionId: string, messageId: string) => {
      const runtime = queueRuntime(sessionId);
      const receipt = runtime?.dispatch({
        type: "queue.remove",
        id: messageId,
      });
      if (receipt?.accepted) onRuntimeQueueRemoved(messageId);
      return !!receipt?.accepted;
    },
    [queueRuntime, onRuntimeQueueRemoved],
  );

  const onQueuedMessageEditingChange = useCallback(
    (sessionId: string, messageId?: string) => {
      const runtime = queueRuntime(sessionId);
      runtime?.dispatch({ type: "queue.editing", id: messageId });
    },
    [queueRuntime],
  );

  const onEditQueuedMessage = useCallback(
    (sessionId: string, messageId: string, text: string): Promise<boolean> => {
      const runtime = queueRuntime(sessionId);
      if (!runtime) return Promise.resolve(false);
      // The message may have been sent meanwhile. Whoever edited it is told,
      // so the edited text is handed back instead of being dropped.
      const taken = !!runtime.dispatch({ type: "queue.edit", id: messageId, text }).accepted;
      if (runtime.snapshot().editingId === messageId) {
        runtime.dispatch({ type: "queue.editing", id: undefined });
      }
      return Promise.resolve(taken);
    },
    [queueRuntime],
  );

  const onSteerQueuedMessage = useCallback(
    (sessionId: string, messageId: string, wait = false): boolean => {
      const runtime = queueRuntime(sessionId);
      return !!runtime?.dispatch({ type: "queue.sendNow", id: messageId, wait }).accepted;
    },
    [queueRuntime],
  );

  const dispatchWindowQueue = useCallback(
    async (open: Session, command: QueueCommand, paths?: Pick<Session, "cwd" | "worktreeCwd">, signal?: AbortSignal) => {
      const unavailable = { accepted: false, error: "Open it on the Mac to answer this chat" };
      if (isMonoSession(open.id) || sessionState.session(open.id) !== open) {
        return unavailable;
      }
      const watching = viewsChat(open.id);
      if (paths && !watching) {
        return unavailable;
      }
      const target = paths ?? open;
      const session = watching ? await chatAsRun(open.id, open) : open;
      if (signal?.aborted || (watching && (!viewsChat(open.id) || sessionState.session(open.id) !== open))) {
        return unavailable;
      }
      if (watching && session && (session.cwd !== target.cwd || session.worktreeCwd !== target.worktreeCwd ||
        session.ephemeral || session.inboxAsk || session.pendingSwitch || session.worktreeRemoved)) {
        return unavailable;
      }
      if (command.type === "send") {
        const { id, text, attachments, intent } = command.message;
        if (session && tookRequest(session, id)) {
          return { accepted: true };
        }
        // Without a runtime a steer reports success before the agent has it. Queue
        // it instead: the phone clears its draft on this answer.
        const followUpBehavior = !watching && queueRuntime(open.id) ? undefined : "queue" as const;
        const options = { appRequestId: id, followsUp: true, intent, followUpBehavior };
        // Only a late answer from the owner fails here: the phone keeps its
        // words and is told to look before it sends them again.
        const taken = watching
          ? await sendPhoneMessageToOwner(open.id, text, attachments, options, target).catch(() => LATE_ANSWER)
          : await submitUserMessage(open.id, text, attachments, options);
        if (taken === LATE_ANSWER) {
          return { accepted: false, error: LATE_ANSWER };
        }
        return taken
          ? { accepted: true }
          : { accepted: false, error: "The Mac couldn't send this message. Try again when the chat is ready." };
      }
      if (!session) {
        return { accepted: false, error: NO_OWNER_COPY };
      }
      const write = async (name: RelayedHandler, args: unknown[], here: () => unknown) => {
        try {
          const taken = await chatWrite(session.id, name, args, here, watching ? target : undefined);
          if (taken === false) {
            return { accepted: false, error: command.type === "queue.sendNow"
              ? "The Mac could not send this message. Try again when the chat is ready."
              : "This message was already sent or removed" };
          }
          return { accepted: true };
        } catch (error) {
          return { accepted: false, error: error instanceof Error ? error.message : String(error) };
        }
      };
      if (command.type === "queue.edit" || command.type === "queue.remove") {
        const error = windowQueueError(command, session.queuedMessages, session.editingQueuedMessageId,
          session.sendingQueuedMessageId === command.id);
        if (error) return { accepted: false, error };
        if (command.type === "queue.remove") {
          return write("onDeleteQueuedMessage", [command.id], () => {
            onDeleteQueuedMessage(session.id, command.id);
          });
        }
        return write("onEditQueuedMessage", [command.id, command.text], () => {
          if (!session.busy && pausedForRowErrors(session)) {
            repairedIdleQueues.current.add(session.id);
          }
          void onEditQueuedMessage(session.id, command.id, command.text);
        });
      }
      if (!session.queuedMessages?.some(row => row.id === command.id))
        return { accepted: false, error: "This message was already sent or removed" };
      if (session.sendingQueuedMessageId === command.id)
        return { accepted: false, error: "This message is already being sent" };
      if (command.type === "queue.move") {
        return write("onMoveQueuedMessage", [command.id, command.index], () => {
          onMoveQueuedMessage(session.id, command.id, command.index);
        });
      }
      return write("onSteerQueuedMessage", [command.id, command.wait],
        () => onSteerQueuedMessage(session.id, command.id, command.wait));
    },
    [sessionState, onMoveQueuedMessage, onSteerQueuedMessage, onDeleteQueuedMessage, onEditQueuedMessage, queueRuntime, submitUserMessage],
  );

  return {
    queueRuntime,
    onMoveQueuedMessage,
    onRuntimeQueueRemoved,
    onDeleteQueuedMessage,
    onQueuedMessageEditingChange,
    onEditQueuedMessage,
    onSteerQueuedMessage,
    dispatchWindowQueue,
  };
}

type UseResumeQueueArgs = {
  queueRuntime: (sessionId: string) => SessionRuntime | undefined;
};

export function useResumeQueue(args: UseResumeQueueArgs) {
  const { queueRuntime } = args;

  const onResumeQueue = useCallback(
    (sessionId: string) => {
      const runtime = queueRuntime(sessionId);
      runtime?.dispatch({ type: "queue.resume" });
    },
    [queueRuntime],
  );

  return { onResumeQueue };
}

type UseQueueHoldsArgs = {
  queueRuntime: (sessionId: string) => SessionRuntime | undefined;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function useQueueHolds(args: UseQueueHoldsArgs) {
  const { queueRuntime, sessionsRef, setSessions } = args;

  // App holds on a follow-up queue (spec continue-in-harness, "Queue
  // holds"). A runtime keeps them itself; a queue the app drains keeps them
  // on the session. Only the owner's own key releases a hold.
  const holdQueue = useCallback(
    (sessionId: string, owner: "handoff" | "continue", key: string) => {
      const runtime = queueRuntime(sessionId);
      if (runtime) {
        if (
          !runtime
            .snapshot()
            .holds.some((h) => h.owner === owner && h.key === key)
        ) {
          runtime.dispatch({ type: "queue.hold", owner, key });
        }
        return;
      }
      // The same list back when the hold is already there: this runs on
      // every sessions change while a continuation waits.
      const apply = (list: Session[]) => {
        const s = list.find((item) => item.id === sessionId);
        if (!s || s.queueHolds?.some((h) => h.owner === owner && h.key === key))
          return list;
        const held: Session = {
          ...s,
          queueHolds: reduceHolds(s.queueHolds ?? [], {
            type: "hold",
            owner,
            key,
            ids: (s.queuedMessages ?? []).map((m) => m.id),
          }),
        };
        return list.map((item) => (item === s ? held : item));
      };
      sessionsRef.current = apply(sessionsRef.current);
      setSessions(apply);
    },
    [queueRuntime],
  );
  const releaseQueue = useCallback(
    (sessionId: string, owner: "handoff" | "continue", key: string) => {
      const runtime = queueRuntime(sessionId);
      if (runtime) {
        if (
          runtime
            .snapshot()
            .holds.some((h) => h.owner === owner && h.key === key)
        ) {
          runtime.dispatch({ type: "queue.release", owner, key });
        }
      }
      const apply = (list: Session[]) => {
        const s = list.find((item) => item.id === sessionId);
        if (!s?.queueHolds?.some((h) => h.owner === owner && h.key === key))
          return list;
        const queueHolds = reduceHolds(s.queueHolds, {
          type: "release",
          owner,
          key,
        });
        const next: Session = { ...s, queueHolds };
        if (!queueHolds.length) delete next.queueHolds;
        return list.map((item) => (item === s ? next : item));
      };
      sessionsRef.current = apply(sessionsRef.current);
      setSessions(apply);
    },
    [queueRuntime],
  );

  return { holdQueue, releaseQueue };
}
