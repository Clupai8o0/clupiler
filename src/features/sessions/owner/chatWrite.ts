import {
  remoteSessionActions,
  type RemoteActions,
} from "../../connections/model/remoteSessionActions";
import type { SubmissionAcceptance } from "../../../app/model/submissionAcceptance";
import type { Attachment, Session } from "../model/session";
import type { SubmitOptions } from "../runtime/chatTurns";
import { BUSY_PHASES, type RuntimeSnapshot } from "../runtime/runtimeTypes";
import { viewedChatState, viewsChat } from "./chatOwnership";
import {
  answersLate,
  ownersCopy,
  relayToOwner,
  reportLateProblem,
  type BackgroundWrite,
  type RelayedHandler,
} from "./viewedChat";

/**
 * Writers from outside a chat's pane: the phone, the CLI, automations, the
 * app's own effects. A chat another window runs has only a place-holding copy
 * here, so a write made to it would be lost and a read of it would be wrong.
 * These three send the write to the window that runs the chat and read the
 * copy that window sent.
 */

/** Said when nothing is known of a chat another window runs: its copy has
 * not come, and this window's own says nothing true about it. */
export const NO_OWNER_COPY =
  "This session runs in another window that has not answered yet. Try again in a moment.";

// A function cannot cross to another window, and dropping it would leave its
// caller waiting for an outcome that never comes.
function holdsCallback(options: unknown): boolean {
  return (
    typeof options === "object" &&
    options !== null &&
    Object.values(options).some((value) => typeof value === "function")
  );
}

function ownerActions(chatId: string, draftProject?: string): RemoteActions {
  const ask = (name: RelayedHandler | BackgroundWrite, args: unknown[]) =>
    relayToOwner(chatId, name, args);
  // Yes only when the owner said yes: a refusal and an owner that cannot be
  // reached both mean the write was not made.
  const taken = (asked: Promise<unknown>) =>
    asked.then(
      (answer) => answer === true,
      () => false,
    );
  const quietly = (asked: Promise<unknown>) =>
    asked.then(
      () => undefined,
      () => undefined,
    );
  return {
    buildPlan: (blockId, target) => void quietly(ask("onBuildPlan", [blockId, target])),
    submit: (text, attachments, options) =>
      holdsCallback(options) ? false : taken(ask("onSend", [text, attachments, options])),
    // An empty chat can change projects while an app draft is in flight.
    saveDraft: (text, attachments, appRequestId) => {
      const args = appRequestId ? [text, attachments, appRequestId] : [text, attachments];
      if (appRequestId && draftProject !== undefined) {
        args.push(draftProject);
      }
      return taken(ask("onSaveDraft", args));
    },
    // Not quiet: the phone and the CLI wait on a Stop and tell a refusal.
    stop: () => ask("onStop", []).then(() => undefined),
    compact: () => {
      void quietly(ask("onCompactContext", []));
      return true;
    },
    approve: (requestId, decision) => void quietly(ask("onApproval", [requestId, decision])),
    // Nobody waits on an answer, so words typed as one are shown when the
    // owner does not take them. A picked option is one click to pick again.
    answer: (requestId, reply) => {
      const typed = reply.kind === "answered" ? Object.values(reply.custom ?? {}).filter((text) => text.trim()) : [];
      const words = typed.map((text) => `“${text}”`).join(", ");
      void ask("onQuestionReply", [requestId, reply]).then(
        (taken) => {
          if (taken === false && words) {
            reportLateProblem(`The other window did not take this answer: ${words}.`);
          }
        },
        (error: unknown) => {
          if (words) {
            reportLateProblem(answersLate(error)
              ? `The other window has not answered yet. This answer may still go through: ${words}.`
              : `The other window did not take this answer: ${words}. ${error instanceof Error ? error.message : String(error)}`);
          }
        },
      );
    },
  };
}

// Set by the window that runs a chat, for its own turns. Another window that
// sent one would have its message start, rewind or settle the wrong thing.
const OWNERS_OWN: (keyof SubmitOptions)[] = [
  "resendEdited",
  "managed",
  "continuation",
  "awaited",
  "monoBubble",
  "monoSessionCompletion",
  "orchestrationRetry",
  "resumeFromLimit",
  "runtimeTurn",
  "projectLocationReady",
  "onSettled",
  "onResendRejected",
];

function isAttachment(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const file = value as Record<string, unknown>;
  const optional = (key: string, type: string) => file[key] === undefined || typeof file[key] === type;
  return (
    typeof file.id === "string" &&
    typeof file.name === "string" &&
    typeof file.mimeType === "string" &&
    (file.kind === "image" || file.kind === "audio" || file.kind === "file") &&
    typeof file.size === "number" &&
    Number.isFinite(file.size) &&
    file.size >= 0 &&
    optional("copyFromPath", "boolean") &&
    ["path", "data", "dataPath", "previewUrl"].every((key) => optional(key, "string"))
  );
}

/** Files another window passed on, each as the app makes them. */
export function filesAsSent(value: unknown): value is Attachment[] {
  return Array.isArray(value) && value.every(isAttachment);
}

/**
 * The owner's check of a message another window passed on: its parts as
 * sent, or nothing when it is not a message this window may take.
 */
export function sentFromOutside(
  text: unknown,
  attachments: unknown,
  options: unknown,
): { text: string; attachments: Attachment[]; options: SubmitOptions } | undefined {
  if (typeof text !== "string" || !filesAsSent(attachments)) return undefined;
  if (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) {
    return undefined;
  }
  const given = (options ?? {}) as SubmitOptions;
  if (holdsCallback(given) || OWNERS_OWN.some((key) => given[key] !== undefined)) return undefined;
  return { text, attachments: attachments as Attachment[], options: given };
}

/** While a message starts a turn or reaches the agent as a follow-up it
 * can have neither a queue row nor a transcript block. The owner can
 * check its runtime then, even if a retry came from a different window. */
export function tookRequest(chat: Session, requestId: string | undefined, live?: RuntimeSnapshot): boolean {
  return (
    !!requestId &&
    (chat.blocks.some((block) => block.appRequestId === requestId) ||
      !!chat.queuedMessages?.some((message) => message.id === requestId) ||
      !!live && (live.steeringIds.includes(requestId) ||
        live.pendingSteers.some((message) => message.id === requestId) ||
        live.queue.some((message) => message.id === requestId) ||
        (BUSY_PHASES.has(live.phase) && live.turn?.request.id === requestId)))
  );
}

/**
 * A message for a chat another window runs, for a sender that tells each
 * outcome: yes or no as the owner said, and a failure in the owner's own
 * words when it cannot be reached or answers late ("not taken" would be
 * wrong for a message that may still go through).
 */
export async function ownerTook(
  chatId: string,
  text: string,
  attachments: Attachment[],
  options: SubmitOptions,
): Promise<boolean> {
  return (await relayToOwner(chatId, "onSend", [text, attachments, options])) === true;
}

/** What a pane answered at once, or the owner's answer when it comes. */
export function acceptance(answer: SubmissionAcceptance | void): SubmissionAcceptance {
  return typeof answer === "object" ? answer : !!answer;
}

/**
 * How to act on a chat something else runs: through its open pane when that
 * pane reaches a remote engine, else straight to the window that runs it. A
 * pane that only watches says yes before the owner has answered, so it is
 * passed by: the owner's own answer is the one a writer is told. Nothing for
 * a chat on a remote engine with no pane open, and for a chat this window
 * runs itself.
 */
export function elsewhereActions(chatId: string, draftProject?: string): RemoteActions | undefined {
  const pane = remoteSessionActions(chatId);
  if (pane && !pane.watching) {
    return pane;
  }
  return viewsChat(chatId) ? ownerActions(chatId, draftProject) : pane;
}

/**
 * Makes one write to a chat: here when this window runs it, else in the
 * window that does, by the name of its pane handler. Fails with that window's
 * words when it refuses or cannot be reached.
 */
export async function chatWrite<Result>(
  chatId: string,
  name: RelayedHandler | BackgroundWrite,
  args: unknown[],
  here: () => Result | Promise<Result>,
  expectedPaths?: Pick<Session, "cwd" | "worktreeCwd">,
): Promise<Result | unknown> {
  return viewsChat(chatId) ? relayToOwner(chatId, name, args, expectedPaths) : here();
}

/**
 * Each chat as the window running it has it right now. This window's copy of
 * a watched chat is never busy and holds no draft or question, so nothing may
 * be decided from it. A watched chat whose owner has sent no copy yet is left
 * out: nothing is known about it.
 */
export function chatsAsRun(mine: readonly Session[]): Session[] {
  return mine.flatMap((chat) => {
    if (!viewsChat(chat.id)) {
      return [chat];
    }
    const sent = viewedChatState(chat.id) as Session | undefined;
    return sent?.id === chat.id ? [sent] : [];
  });
}

/**
 * The chat as the window running it has it: this window's own when it runs
 * the chat, else the copy the owner sent, waited for a moment. Nothing when
 * no copy came: the caller then does not know whether the chat is busy, has
 * a draft or took a request already, and must not guess from its own copy.
 */
export async function chatAsRun(
  chatId: string,
  mine: Session | undefined,
  waitMs?: number,
): Promise<Session | undefined> {
  return viewsChat(chatId) ? ownersCopy(chatId, waitMs) : mine;
}
