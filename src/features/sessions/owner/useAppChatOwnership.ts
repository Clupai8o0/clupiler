import type { Dispatch, RefObject, SetStateAction } from "react";
import { isQuitSaving } from "../../../app/model/appLifecycle";
import { updateSessionState } from "../../../app/model/sessionState";
import { bindHarnessSession, isLiveHarness } from "../../../integrations/harness";
import { attachMonoLaunch, canStartAppMessage, checkAppMessage } from "../../agent-app/model/agentChat";
import { attachArtifactCard, isArtifactCard } from "../../artifacts/postArtifactCard";
import { checkRepairChat, isCiRepairRequest, startCiRepair } from "../../inbox/model/ciRepairChat";
import { pendingPhoneSend } from "../../mobile/model/phoneRequest";
import { broadcastTarget } from "../../messages/model/sendCandidates";
import { isMonoSession } from "../../monos/model/mono";
import { sanitizeMonoSpawnedSessions } from "../../monos/model/monoSpawnedSessions";
import { orchestrator } from "../../orchestration/model/orchestration";
import { useKeepAwake } from "../../power/hooks/useKeepAwake";
import { sameProjectPath } from "../../projects/model/recents";
import type { ArchiveMode } from "../../tidy/model/archiveRefusals";
import { restoreTidyFolder } from "../../tidy/model/folderCleanup";
import type { WorkspaceTab } from "../../workspace/model/layout";
import {
  dropUnsavedChatState,
  flushChatState,
  hasSavedChatState,
  refreshSavedChatState,
  typedInThisWindow,
} from "../data/chatStateStore";
import type { WindowModelRuns } from "../data/sessionCache";
import {
  flushSessionWrites,
  peekSession,
  persistFingerprint,
  replaceInFlightSessions,
  shouldPersistSession,
} from "../data/sessionStore";
import { isPreparingHandoff } from "../model/handoff";
import { queueEditError } from "../model/messageQueue";
import { canAutoContinue, inFlightRefs, inFlightSnapshotKey } from "../model/inFlight";
import { chatsToAsk, commitRequest } from "../model/rewindBlocked";
import { isKnownHarness, sessionWorkCwd, type QueuedMessage, type Session } from "../model/session";
import type { HandbackMeta } from "../model/sessionHandback";
import type { SessionStateStore } from "../model/sessionStateStore";
import { validateMobileUsageLimit } from "../model/usageLimit";
import { armedChatGone } from "../model/usageLimitResume";
import { disposeRuntime, runtimeFor, subscribeRuntimeWork, workingRuntimeIds } from "../runtime/appRuntimes";
import type { Submit } from "../runtime/chatTurns";
import { adoptChat, chatWasSaved, unsentChatTypedIn } from "./adoption";
import { adoptsChat, heldChatsChanged } from "./chatOwnership";
import { filesAsSent, sentFromOutside, tookRequest } from "./chatWrite";
import { useChatOwnership, type ChatOwnershipHost } from "./useChatOwnership";

type UseAppChatOwnershipArgs<PaneProps extends ChatOwnershipHost["handlers"]> = {
  sessions: Session[];
  sessionState: SessionStateStore;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  sessionPaneProps: PaneProps;
  submitUserMessage: Submit;
  deliverHandback: (
    leadId: string,
    workerCwd: string,
    meta: HandbackMeta,
    attempt: number,
    fails?: number,
  ) => void;
  queueMonoSessionCompletionRef: RefObject<(
    monoId: string,
    message: QueuedMessage,
    current?: () => QueuedMessage | undefined,
    attempt?: number,
  ) => Promise<void>>;
  windowClosing: RefObject<boolean>;
  openingSessionIds: RefObject<Set<string>>;
  writeHolds: RefObject<Map<string, number>>;
  runtimeRestoreChecked: RefObject<Set<string>>;
  sawInFlight: RefObject<boolean>;
  tabsRef: RefObject<WorkspaceTab[]>;
  inFlightSyncKey: RefObject<string | null>;
  ensureOpenSessionRef: RefObject<(sessionId: string) => Promise<Session | null>>;
  invalidateLoadedSession: (sessionId: string) => void;
  loadStoredSession: (sessionId: string) => Promise<Session | null>;
  deletedElsewhere: RefObject<Set<string>>;
  onRemoveHistorySession: (
    sessionId: string,
    mode: "archive" | "delete",
    skipDeleteConfirm?: boolean,
    origin?: "ui" | "cli",
    tidy?: ArchiveMode,
  ) => Promise<boolean>;
  windowRuns: WindowModelRuns;
  adoptedCutOff: RefObject<Set<string>>;
  lastPersisted: RefObject<Map<string, string>>;
};

export function useAppChatOwnership<PaneProps extends ChatOwnershipHost["handlers"]>(
  args: UseAppChatOwnershipArgs<PaneProps>,
) {
  useKeepAwake();
  const {
    sessions,
    sessionState,
    sessionsRef,
    setSessions,
    sessionPaneProps,
    submitUserMessage,
    deliverHandback,
    queueMonoSessionCompletionRef,
    windowClosing,
    openingSessionIds,
    writeHolds,
    runtimeRestoreChecked,
    sawInFlight,
    tabsRef,
    inFlightSyncKey,
    ensureOpenSessionRef,
    invalidateLoadedSession,
    loadStoredSession,
    deletedElsewhere,
    onRemoveHistorySession,
    windowRuns,
    adoptedCutOff,
    lastPersisted,
  } = args;

  const everSaved = (id: string) =>
    chatWasSaved(
      id,
      sessionsRef.current.find((session) => session.id === id),
      shouldPersistSession,
    );
  // The owner may have started editing or sending the row since the last
  // copy went out. A change from another window must not clear that lock.
  const checkQueue = (chatId: string, messageId: unknown) => {
    const chat = sessionState.session(chatId);
    const live = runtimeFor(chatId)?.snapshot();
    if (typeof messageId !== "string" || !chat) {
      throw new Error("This message was already sent or removed");
    }
    if (chat.editingQueuedMessageId === messageId || live?.editingId === messageId) {
      throw new Error("This message is being edited on the Mac");
    }
    if (chat.sendingQueuedMessageId === messageId || live?.steeringIds.includes(messageId) ||
      live?.pendingSteers.some(message => message.id === messageId)) {
      throw new Error("This message is already being sent");
    }
  };
  // A phone request carries the limit it saw. A new limit, even on the
  // same chat, needs its own confirmation. Pane buttons have no token.
  const checkLimit = (chatId: string, token: unknown, automatic: boolean) => {
    if (token !== undefined) {
      const chat = sessionState.session(chatId);
      if (!chat) {
        throw new Error("Session is no longer available");
      }
      validateMobileUsageLimit(chat, token, automatic);
    }
  };
  // One window runs each chat. Another window that has it open shows it and
  // passes its buttons here; when this window lets a chat go, that one takes
  // it over by reading it again, as if it had just been opened.
  useChatOwnership(sessions, sessionState, {
    handlers: {
      ...sessionPaneProps,
      onSaveDraft: (chatId: string, ...args: unknown[]) => {
        const save = sessionPaneProps.onSaveDraft;
        const [text, files, requestId, cwd] = args;
        if (files != null && !filesAsSent(files)) {
          return false;
        }
        // A retry can arrive after this window sent the original message.
        if (requestId != null) {
          const chat = sessionsRef.current.find((session) => session.id === chatId);
          if (!chat || typeof text !== "string" || typeof requestId !== "string") {
            return false;
          }
          if (cwd !== undefined && (typeof cwd !== "string" || !sameProjectPath(chat.cwd, cwd))) {
            return false;
          }
          try {
            const previous = checkAppMessage(chat, text, requestId);
            if (previous) {
              return previous.draft;
            }
          } catch {
            return false;
          }
        }
        return typeof save === "function" && save(chatId, ...args.slice(0, 3));
      },
      onEditQueuedMessage: (chatId: string, messageId: unknown, text: unknown) => {
        checkQueue(chatId, messageId);
        // The list in the other window checks an edit against its own copy
        // of the row, which can be behind this one.
        const row = sessionState.session(chatId)?.queuedMessages?.find((message) => message.id === messageId) ??
          runtimeFor(chatId)?.snapshot().queue.find((message) => message.id === messageId);
        const problem = row && typeof text === "string" ? queueEditError(row, text) : undefined;
        if (problem) {
          throw new Error(problem);
        }
        const edit = sessionPaneProps.onEditQueuedMessage;
        return typeof edit === "function" && typeof text === "string" && edit(chatId, messageId, text);
      },
      onDeleteQueuedMessage: (chatId: string, messageId: unknown) => {
        checkQueue(chatId, messageId);
        const remove = sessionPaneProps.onDeleteQueuedMessage;
        return typeof remove === "function" && remove(chatId, messageId);
      },
      onUsageLimitResume: (chatId: string, token?: unknown) => {
        checkLimit(chatId, token, false);
        const resume = sessionPaneProps.onUsageLimitResume;
        return typeof resume === "function" && resume(chatId);
      },
      onUsageLimitResumeAtReset: (chatId: string, enabled: unknown, token?: unknown) => {
        checkLimit(chatId, token, true);
        const automatic = sessionPaneProps.onUsageLimitResumeAtReset;
        return typeof automatic === "function" && typeof enabled === "boolean" && automatic(chatId, enabled);
      },
      // Only this window knows which chats lead a run. Tell the caller why
      // a switch is refused before it applies the rest of the model choice.
      onModelChange: (chatId: string, harness: unknown, model: unknown) => {
        const change = sessionPaneProps.onModelChange;
        if (!isKnownHarness(harness) || typeof model !== "string" || typeof change !== "function") {
          throw new Error("That model is not available for this chat.");
        }
        const chat = sessionState.session(chatId);
        if (chat && isPreparingHandoff(chat)) {
          throw new Error("Wait for the handoff to finish before switching models.");
        }
        const refused = orchestrator.switchError(chatId, harness);
        if (refused) {
          throw new Error(refused);
        }
        return change(chatId, harness, model);
      },
      // What another window's own work writes into a chat this one runs.
      onMonoLaunch: (chatId: string, turn: unknown, launch: unknown) => {
        const [entry] = sanitizeMonoSpawnedSessions([launch]);
        return typeof turn === "string" && !!entry && isMonoSession(chatId) &&
          attachMonoLaunch(sessionState, chatId, turn, entry);
      },
      onCommitRequest: async (chatId: string, action: unknown) => {
        // The last published copy can still look idle when a turn just began.
        if ((action !== "merge" && action !== "rewind") ||
            !chatsToAsk([chatId], sessionsRef.current).length) {
          return false;
        }
        try {
          return await submitUserMessage(chatId, commitRequest(action));
        } catch {
          return false;
        }
      },
      onCiRepair: async (chatId: string, cwd: unknown, request: unknown) => {
        if (typeof cwd !== "string" || !isCiRepairRequest(request)) {
          return false;
        }
        try {
          checkRepairChat(sessionsRef.current.find((session) => session.id === chatId), cwd, true);
          await startCiRepair(chatId, cwd, request, submitUserMessage);
          return true;
        } catch {
          return false;
        }
      },
      onArtifactCard: async (chatId: string, card: unknown, turnId: unknown) => {
        // An omitted turn id crosses the window boundary as null.
        if (!isArtifactCard(card) || (turnId != null && typeof turnId !== "string")) {
          return false;
        }
        try {
          return await attachArtifactCard(sessionState, chatId, card, turnId ?? undefined);
        } catch {
          return false;
        }
      },
      onHandback: (leadId: string, workerCwd: unknown, meta: unknown) => {
        if (typeof workerCwd !== "string" || !meta || typeof meta !== "object")
          return false;
        deliverHandback(leadId, workerCwd, meta as HandbackMeta, 0);
        return true;
      },
      onMonoReport: (monoId: string, message: unknown) => {
        if (
          !message ||
          typeof message !== "object" ||
          typeof (message as QueuedMessage).id !== "string"
        )
          return false;
        void queueMonoSessionCompletionRef.current(monoId, message as QueuedMessage);
        return true;
      },
      // A message from outside the pane in another window: the phone, the
      // CLI. It answers once the message was taken, so the sender is told the
      // truth, and a request this chat already took is not sent twice.
      onSend: async (chatId: string, text: unknown, attachments: unknown, options: unknown) => {
        const asked = sentFromOutside(text, attachments, options);
        if (!asked) return false;
        const pending = pendingPhoneSend(chatId, asked.options.appRequestId);
        if (pending) {
          return pending;
        }
        const chat = sessionsRef.current.find((session) => session.id === chatId);
        const { appRequestId, appTarget, followsUp } = asked.options;
        try {
          if (appTarget && (!chat || !canStartAppMessage(chat, appTarget))) {
            return false;
          }
          // sessions.send gives CLI and MCP requests the app- prefix. A draft
          // with that id is still unsent, even if it just reached the owner.
          if (chat && !followsUp && appRequestId?.startsWith("app-")) {
            const previous = checkAppMessage(chat, asked.text, appRequestId);
            if (previous) {
              return !previous.draft;
            }
          } else if (chat && tookRequest(chat, appRequestId, runtimeFor(chatId)?.snapshot())) {
            return true;
          } else if (chat && appRequestId?.startsWith("all-")) {
            // Send to all leaves out a chat that is busy, waiting on the
            // person or holding a draft. The sender saw a copy; this window
            // knows. A refusal throws, and the sender is told no.
            broadcastTarget(chat, appRequestId, {
              isMono: isMonoSession,
              isOrchestration: (session) => !!session.orchestrationLeadId || !!orchestrator.run(session.id),
            });
          }
          return (await submitUserMessage(chatId, asked.text, asked.attachments, asked.options)) === true;
        } catch {
          return false;
        }
      },
    },
    closing: () => isQuitSaving() || windowClosing.current,
    update: (change) => updateSessionState(sessionsRef, setSessions, change),
    // A closed chat stays this window's only while something of it works
    // here; an idle one is free for another window to run.
    running: () => [
      ...workingRuntimeIds(),
      ...openingSessionIds.current,
      ...writeHolds.current.keys(),
    ],
    watchRunning: subscribeRuntimeWork,
    released: async (chatId) => {
      // Another window may run it next: what is in memory here is then old,
      // so the chat's runtime is made again from what is saved.
      if (sessionsRef.current.some((session) => session.id === chatId)) return;
      runtimeRestoreChecked.current.delete(chatId);
      // Its run, if another window starts or changes one, is read again here.
      orchestrator.letGo(chatId);
      // The chat stays this window's until its last save is in: the next
      // window reads that save, and one that lands later would be refused.
      await disposeRuntime(chatId, false).catch(() => undefined);
      await Promise.all([
        flushSessionWrites(chatId),
        flushChatState().catch(() => undefined),
      ]);
      // The list of running turns is written without this chat before it is
      // let go. A window starting up just then would else find the chat free
      // and still listed, and take its finished turn for one cut off.
      if (sawInFlight.current && !isQuitSaving()) {
        const refs = inFlightRefs(sessionsRef.current, tabsRef.current);
        inFlightSyncKey.current = inFlightSnapshotKey(refs);
        await replaceInFlightSessions(refs).catch(() => undefined);
      }
    },
    // A chat whose tab is closed here while its agent still works is held
    // without being loaded: another window that shows it needs it loaded.
    load: async (chatId) => {
      if (openingSessionIds.current.has(chatId)) return;
      if (![...workingRuntimeIds()].includes(chatId)) return;
      try {
        await ensureOpenSessionRef.current(chatId);
      } finally {
        openingSessionIds.current.delete(chatId);
        heldChatsChanged();
      }
    },
    adopt: (chatId) =>
      adoptChat(chatId, {
        isOpen: (id) => sessionsRef.current.some((session) => session.id === id),
        isOpening: (id) => openingSessionIds.current.has(id),
        read: async (id) => {
          await restoreTidyFolder(id, invalidateLoadedSession).catch(() => undefined);
          invalidateLoadedSession(id);
          // Nothing this window held beside the chat counts: another window
          // ran it, and may have sent the queue that is remembered here.
          dropUnsavedChatState(id);
          const [loaded, state] = await Promise.all([
            loadStoredSession(id),
            refreshSavedChatState(id),
          ]);
          if (!state.ok) throw new Error("What is saved beside the chat could not be read.");
          // A saved chat that came back empty was not read: only a chat that
          // is not saved at all (deleted, or never written) answers nothing.
          if (!loaded && !(await armedChatGone(() => peekSession(id)))) {
            throw new Error("The saved chat could not be read.");
          }
          return loaded;
        },
        gone: async (id) => {
          // A Mono's conversation is not closed from under it, and a chat
          // with nothing sent yet was never saved: no saved chat does not
          // mean its owner deleted it. What was typed in it stays.
          if (isMonoSession(id) || !everSaved(id)) return false;
          // Its owner removed its only block, a saved draft, and the chat
          // went on: a delete takes what is saved beside the chat with it,
          // and the read just made found some.
          if (hasSavedChatState(id)) return false;
          // The same with nothing saved beside it, when something is typed
          // into it here: the chat stays, and so does what is typed.
          if (
            unsentChatTypedIn(
              id,
              sessionsRef.current.find((session) => session.id === id),
              typedInThisWindow(id),
            )
          ) {
            return false;
          }
          return armedChatGone(() => peekSession(id));
        },
        blank: (id) => {
          const open = sessionsRef.current.find((session) => session.id === id);
          return open && !shouldPersistSession(open) ? open : undefined;
        },
        close: async (id) => {
          // The delete is this window's to finish: it closes the chat's tabs
          // and clears what is left of it, as its own delete would. Until
          // that is done the chat stays one this window only shows, so
          // nothing saves it back; a close that has to wait is tried again.
          deletedElsewhere.current.add(id);
          try {
            while (
              adoptsChat(id) &&
              sessionsRef.current.some((session) => session.id === id) &&
              !(await onRemoveHistorySession(id, "delete", true, "cli"))
            ) {
              await new Promise((done) => setTimeout(done, 500));
            }
          } finally {
            deletedElsewhere.current.delete(id);
          }
        },
        place: (id, loaded, saved) => {
          const restored = saved ? windowRuns.restore(loaded) : loaded;
          if (
            !restored.worktreeRemoved &&
            restored.providerSessionId &&
            isLiveHarness(restored.harness)
          ) {
            bindHarnessSession(
              restored.harness,
              restored.id,
              restored.providerSessionId,
              sessionWorkCwd(restored),
              restored.providerAccountId,
              restored.blocks,
            );
          }
          // The old window's user chose to stop this turn when closing it:
          // picking it up here by itself would undo that choice.
          if (canAutoContinue(restored)) adoptedCutOff.current.add(id);
          if (saved) lastPersisted.current.set(restored.id, persistFingerprint(restored));
          // What this window still held of the chat is older than the copy.
          void disposeRuntime(id, false);
          runtimeRestoreChecked.current.delete(id);
          updateSessionState(sessionsRef, setSessions, (open) =>
            open.map((session) => (session.id === id ? restored : session)),
          );
        },
      }),
  });
}
