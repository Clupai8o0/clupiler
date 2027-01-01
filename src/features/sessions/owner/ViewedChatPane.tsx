import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { registerRemoteSessionActions } from "../../connections/model/remoteSessionActions";
import type { Session } from "../model/session";
import type { SessionPaneProps } from "../ui/SessionPane";
import {
  adoptsChat,
  chatOwnershipVersion,
  subscribeChatOwnership,
  subscribeViewedChat,
  viewedChatState,
  viewsChat,
} from "./chatOwnership";
import {
  dismissRefusal,
  EDIT_IN_OWNER,
  keepRefusal,
  keptRefusals,
  relayToOwner,
  reportLateProblem,
  subscribeRefusals,
  type RelayedHandler,
} from "./viewedChat";

export type ViewedChatOverrides = Partial<SessionPaneProps>;

/** Whether another window runs this chat. Changes when that window lets go. */
export function useViewsChat(chatId: string): boolean {
  useSyncExternalStore(subscribeChatOwnership, chatOwnershipVersion);
  return viewsChat(chatId);
}

const noop = () => {};

/** How the app words an answer that did not come in time (see `chat_owner.rs`). */
const STILL_WORKING = "still working";

const MOVING = "This chat is moving to this window. Try again in a moment.";

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A chat another window runs, shown here. The pane is the usual one: it shows
 * what the owner sends, and its buttons are done by the owner.
 */
export function ViewedChat({
  shell,
  render,
}: {
  shell: Session;
  render: (overrides: ViewedChatOverrides) => ReactNode;
}) {
  const chatId = shell.id;
  const sent = useSyncExternalStore(
    (listener) => subscribeViewedChat(chatId, listener),
    () => viewedChatState(chatId),
  );
  // Refusals that carry words typed here stay until they are dismissed, one
  // beside the other, and are kept by chat: they are back when this pane is,
  // and go to a dialog if the chat becomes this window's. Anything else said
  // above the chat goes with the next button pressed.
  const kept = useSyncExternalStore(subscribeRefusals, () => keptRefusals(chatId));
  const [passing, setProblem] = useState<string>();
  const shown = useRef(true);
  const noticed = useRef(passing);
  noticed.current = passing;
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
      // The chat moved to this window with something still said above it:
      // the notice goes with this pane.
      if (viewsChat(chatId)) return;
      const last = noticed.current;
      if (last && last !== MOVING && last !== EDIT_IN_OWNER) reportLateProblem(last);
    };
  }, [chatId]);

  const overrides = useMemo<ViewedChatOverrides>(() => {
    // Once the chat has moved to this window this pane is gone, and the
    // notice above it with it: a refusal that comes then is shown elsewhere.
    const say = (text: string, keep = false) => {
      if (!shown.current) reportLateProblem(text);
      else if (keep) keepRefusal(chatId, text);
      else setProblem(text);
    };
    // The answer comes later than the pane can wait, so a button counts as
    // done once it is passed on, and a refusal is shown above the chat.
    const pass = (name: RelayedHandler, args: unknown[], lost?: string, what?: string) => {
      setProblem(undefined);
      return relayToOwner(chatId, name, args).then(
        (result) => {
          if (result === false && lost) say(lost, true);
          return result !== false;
        },
        (error: unknown) => {
          // The owner took the request and has not answered yet: it was not
          // refused, so saying "not taken" would invite a second send. With
          // words in it the notice is kept like a refusal, so a second slow
          // message does not take the first one's words off the screen.
          const slow = reason(error).includes(STILL_WORKING);
          say(
            slow
              ? `The other window has not answered yet. This may still go through${what ? `: ${what}` : "."}`
              : lost
                ? `${lost} ${reason(error)}`
                : reason(error),
            slow ? !!what : !!lost,
          );
          // Not refused: whoever asked must not take the words back and
          // send them again.
          return slow;
        },
      );
    };
    // While the chat moves here nobody takes a message: saying so at once
    // keeps what was typed in the box.
    const moving = () => {
      if (!adoptsChat(chatId)) return false;
      setProblem(MOVING);
      return true;
    };
    const done = (name: RelayedHandler) => (_: string, ...args: unknown[]) => {
      void pass(name, args);
    };
    return {
      onSubmit: (_, text, attachments, options) => {
        if (moving()) return false;
        if (options?.resendEdited) {
          setProblem(EDIT_IN_OWNER);
          return false;
        }
        void pass(
          "onSubmit",
          [text, attachments, options],
          `The other window did not take this message: “${text}”.`,
          `“${text}”`,
        );
        return true;
      },
      onSaveDraft: (_, text, attachments) => {
        if (moving()) return false;
        void pass(
          "onSaveDraft",
          [text, attachments],
          `The other window did not save this draft: “${text}”.`,
          `“${text}”`,
        );
        return true;
      },
      onRemoveDraft: (_, draftBlockId) => {
        void pass("onRemoveDraft", [draftBlockId]);
        return true;
      },
      onStop: done("onStop"),
      onCompactContext: () => {
        void pass("onCompactContext", []);
        return true;
      },
      onApproval: done("onApproval"),
      onQuestionReply: (_, requestId, reply) => {
        // Words typed as an answer are kept when the owner does not take
        // them (the question was answered there first, say). A picked option
        // is one click to pick again.
        const typed =
          reply.kind === "answered"
            ? Object.values(reply.custom ?? {}).filter((text) => text.trim())
            : [];
        const words = typed.map((text) => `“${text}”`).join(", ");
        void pass(
          "onQuestionReply",
          [requestId, reply],
          words ? `The other window did not take this answer: ${words}.` : undefined,
          words || undefined,
        );
      },
      onQuestionInteraction: done("onQuestionInteraction"),
      onDeleteQueuedMessage: done("onDeleteQueuedMessage"),
      // A no comes back when the message was sent meanwhile: the list then
      // hands the edited text back to the box.
      onEditQueuedMessage: (_, messageId, text) =>
        pass("onEditQueuedMessage", [messageId, text], undefined, `“${text}”`).then((taken) => {
          if (taken || shown.current) return taken;
          // This pane went before the no came back, and its box with it:
          // handed back now, the words would be saved as typed text of a
          // chat this window may no longer have. They are shown instead.
          say(`An edit of a waiting message was not saved: “${text}”.`, true);
          return true;
        }),
      // The owner does not hold a message while it is edited here.
      onQueuedMessageEditingChange: noop,
      onSteerQueuedMessage: done("onSteerQueuedMessage"),
      onMoveQueuedMessage: done("onMoveQueuedMessage"),
      onResumeQueue: done("onResumeQueue"),
      onStopJob: done("onStopJob"),
      onUsageLimitResume: done("onUsageLimitResume"),
      onUsageLimitResumeAtReset: done("onUsageLimitResumeAtReset"),
      onUsageLimitDismiss: done("onUsageLimitDismiss"),
      onUsageLimitAccountChange: done("onUsageLimitAccountChange"),
      onModelChange: done("onModelChange"),
      onModelSettingsChange: done("onModelSettingsChange"),
      onRuntimeModeChange: done("onRuntimeModeChange"),
      onBuildPlan: done("onBuildPlan"),
      onDismissProgress: done("onDismissProgress"),
      onChecklistToggle: done("onChecklistToggle"),
      onChecklistReorder: done("onChecklistReorder"),
      // The chat's folder, its code and where it lives belong to the window
      // that runs it.
      onCwdChange: noop,
      onBranchChange: noop,
      onWorktreeChange: undefined,
      onWorkspaceModeChange: noop,
      onWorktreeBaseChange: noop,
      onPlaceSessionInFolder: noop,
      onRewindCode: undefined,
      onUndoRewind: undefined,
      onDismissRewind: undefined,
      onMergeBack: undefined,
      onAskAgentToFixMerge: undefined,
      onAskChatsToCommit: undefined,
      onSecondOpinion: undefined,
      onHandoff: undefined,
      freshHandoff: undefined,
      // These change the chat itself, which only its owner saves.
      onInboxCardDismiss: undefined,
      onLinkedWorkItemUpdateCardDismiss: undefined,
      onNoteCardDismiss: undefined,
      onHandoffCardDismiss: undefined,
      // An edit of the last message rewinds the chat, as the owner sees it.
      editLastTurnLocked: true,
      onBtwSubmit: undefined,
      onBtwRetry: undefined,
      onBtwDelete: undefined,
      onBtwStop: undefined,
      onBtwModelChange: undefined,
      onNewTerminal: noop,
      onAddToTerminal: undefined,
      onArchiveSession: undefined,
      onDeleteSession: undefined,
      reviewUndoLocked: true,
    };
  }, [chatId]);

  // This pane's own shortcuts and typed text. A writer from outside the
  // pane (the phone, an agent) asks the window that runs the chat itself.
  useEffect(
    () =>
      registerRemoteSessionActions(chatId, {
        watching: true,
        buildPlan: (blockId, target) => void relayToOwner(chatId, "onBuildPlan", [blockId, target]),
        submit: (text, attachments, options) =>
          overrides.onSubmit?.(chatId, text, attachments, options),
        saveDraft: (text, attachments) => overrides.onSaveDraft?.(chatId, text, attachments),
        stop: () => overrides.onStop?.(chatId),
        compact: () => overrides.onCompactContext?.(chatId) ?? false,
        approve: (requestId, decision) => overrides.onApproval?.(chatId, requestId, decision),
        answer: (requestId, reply) => overrides.onQuestionReply?.(chatId, requestId, reply),
      }),
    [chatId, overrides],
  );

  const session = (sent as Session | undefined) ?? shell;
  const notices = [
    ...kept.map((text) => ({ text, kept: true })),
    ...(passing && !kept.includes(passing) ? [{ text: passing, kept: false }] : []),
  ];
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {/* One notice a line, in full and selectable: a notice may hold the only
          copy of words typed here. Each goes on its own. Together they stay
          a fixed height at most, so the chat and its box stay in reach. */}
      <div
        role={notices.length ? "alert" : "status"}
        className="flex max-h-40 shrink-0 flex-col gap-1 overflow-y-auto px-4 py-1.5 text-[12px] text-content/65"
      >
        {notices.length ? (
          notices.map((notice) => (
            <div key={notice.text} className="flex items-start gap-3">
              <span
                data-notice
                className="max-h-24 min-w-0 flex-1 select-text overflow-y-auto whitespace-pre-wrap break-words"
              >
                {notice.text}
              </span>
              <button
                type="button"
                className="shrink-0 rounded-md px-2 py-1 text-content/70 hover:bg-content/8 hover:text-content"
                onClick={() => {
                  if (notice.kept) dismissRefusal(chatId, notice.text);
                  else setProblem(undefined);
                }}
              >
                Dismiss
              </button>
            </div>
          ))
        ) : (
          <span className="min-w-0 truncate">
            This chat runs in another window. What you do here is done there.
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1">{render({ ...overrides, session })}</div>
    </div>
  );
}
