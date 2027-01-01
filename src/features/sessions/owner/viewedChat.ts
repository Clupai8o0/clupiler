import { isRemoteProjectPath } from "../../projects/model/recents";
import type { Session } from "../model/session";
import {
  runsChat,
  sendToOwner,
  subscribeChatOwnership,
  viewedChatState,
  viewsChat,
} from "./chatOwnership";

/**
 * The copy of a chat that the window running it sent here, waited for a
 * moment: it is sent when this window starts to show the chat. For a chat
 * with nothing sent in it yet there is no saved copy, only this one.
 */
export async function ownersCopy(chatId: string, waitMs = 2000): Promise<Session | undefined> {
  for (let waited = 0; viewsChat(chatId); waited += 50) {
    const copy = viewedChatState(chatId) as Session | undefined;
    if (copy?.id === chatId) return copy;
    if (waited >= waitMs) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  return undefined;
}

/**
 * What this window keeps of a chat another window runs. The pane shows what
 * the owner sends; this copy only holds the tab's place. It is never busy and
 * has no queue or limit, so nothing in this window acts on it.
 */
export function viewerShell(session: Session): Session {
  if (
    !session.busy &&
    !session.queuedMessages &&
    !session.queueStatus &&
    !session.usageLimit &&
    !session.jobs &&
    !session.pendingQuestion &&
    !session.pendingSwitch
  ) {
    return session;
  }
  return {
    ...session,
    busy: false,
    queuedMessages: undefined,
    queueStatus: undefined,
    usageLimit: undefined,
    jobs: undefined,
    pendingQuestion: undefined,
    pendingSwitch: undefined,
  };
}

/**
 * Whether the pane shows the copy another window sends. A chat in a project
 * on another machine is run by that machine's engine, not by a window: every
 * window that has it open shows what the engine sends and passes its buttons
 * there. The other window's copy of it is only a tab's place, with nothing in it.
 */
export function showsOwnersCopy(viewed: boolean, cwd: string): boolean {
  return viewed && !isRemoteProjectPath(cwd);
}

export const EDIT_IN_OWNER = "The last message is edited in the window that runs this chat.";

/** Part of what a window is told when the owner took its request and had
 * not answered within the wait (see `chat_owner.rs`): not a refusal, so not a
 * reason to send again. */
const STILL_WORKING = "still working";

export function answersLate(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(STILL_WORKING);
}

const lateListeners = new Set<(problem: string) => void>();

/**
 * A refusal that came after the pane it belongs to was gone: the chat moved
 * to this window while the other one still had the request. The notice above
 * the chat went with the pane, so it is shown by whoever listens here.
 */
export function reportLateProblem(problem: string): void {
  for (const listener of [...lateListeners]) listener(problem);
}

export function subscribeLateProblems(listener: (problem: string) => void): () => void {
  lateListeners.add(listener);
  return () => {
    lateListeners.delete(listener);
  };
}

const refusals = new Map<string, string[]>();
const refusalListeners = new Set<() => void>();
const NO_REFUSALS: string[] = [];
let stopWatchingRefusals: (() => void) | undefined;

function refusalsChanged(): void {
  for (const listener of [...refusalListeners]) listener();
}

/**
 * What the window that runs a chat refused from this one, with the words
 * typed here in it. Kept by chat and not by pane: the pane goes when its tab
 * is closed or another is shown, and the words must not go with it.
 */
export function keptRefusals(chatId: string): string[] {
  return refusals.get(chatId) ?? NO_REFUSALS;
}

export function keepRefusal(chatId: string, text: string): void {
  const before = refusals.get(chatId) ?? NO_REFUSALS;
  if (!before.includes(text)) refusals.set(chatId, [...before, text]);
  stopWatchingRefusals ??= subscribeChatOwnership(handOverRefusals);
  refusalsChanged();
  handOverRefusals();
}

/** Takes one kept notice away and leaves the others. */
export function dismissRefusal(chatId: string, text: string): void {
  const before = refusals.get(chatId);
  if (!before?.includes(text)) return;
  const left = before.filter((kept) => kept !== text);
  if (left.length) refusals.set(chatId, left);
  else refusals.delete(chatId);
  refusalsChanged();
}

export function dismissRefusals(chatId: string): void {
  if (refusals.delete(chatId)) refusalsChanged();
}

export function subscribeRefusals(listener: () => void): () => void {
  refusalListeners.add(listener);
  return () => {
    refusalListeners.delete(listener);
  };
}

/**
 * A chat this window now runs has no notice above it: what was refused
 * while it was only shown here is said in a dialog instead. Called when a
 * chat changes hands and when one is opened here as this window's.
 */
export function handOverRefusals(): void {
  let changed = false;
  for (const [chatId, texts] of [...refusals]) {
    if (!runsChat(chatId)) continue;
    refusals.delete(chatId);
    changed = true;
    reportLateProblem(texts.join("\n\n"));
  }
  if (changed) refusalsChanged();
}

/** For tests: nothing kept, nothing watched. */
export function resetRefusals(): void {
  refusals.clear();
  stopWatchingRefusals?.();
  stopWatchingRefusals = undefined;
}

/** A pane button a watching window passes to the owner, by handler name. */
export type RelayedAction = {
  name: string;
  args: unknown[];
  expectedPaths?: Pick<Session, "cwd" | "worktreeCwd">;
};

/**
 * The pane handlers a watching window may ask the owner to run. Each takes
 * the chat id first and plain data after it. Anything else stays in the
 * window it was clicked in, or is switched off there.
 */
export const RELAYED_HANDLERS = [
  "onSubmit",
  "onSaveDraft",
  "onRemoveDraft",
  "onStop",
  "onCompactContext",
  "onApproval",
  "onQuestionReply",
  "onQuestionInteraction",
  "onDeleteQueuedMessage",
  "onEditQueuedMessage",
  "onSteerQueuedMessage",
  "onMoveQueuedMessage",
  "onResumeQueue",
  "onStopJob",
  "onUsageLimitResume",
  "onUsageLimitResumeAtReset",
  "onUsageLimitDismiss",
  "onUsageLimitAccountChange",
  "onModelChange",
  "onModelSettingsChange",
  "onRuntimeModeChange",
  "onBuildPlan",
  "onDismissProgress",
  "onChecklistToggle",
  "onChecklistReorder",
] as const;

export type RelayedHandler = (typeof RELAYED_HANDLERS)[number];

/**
 * What the app itself writes into a chat from outside its pane: a worker's
 * handback card, a Mono's "session finished" report. In a window that does
 * not run the chat the write would be refused or left in a copy nobody
 * sends, so the window that runs it is asked to make it. `onSend` is a
 * message from outside the pane (the phone, the CLI, an automation): unlike
 * the pane's `onSubmit` it answers only once the message was taken or not.
 * A repair and a commit request need their own checks before starting a turn.
 * An artifact card belongs on the owner's transcript.
 */
export const BACKGROUND_WRITES = [
  "onHandback", "onMonoReport", "onSend", "onArtifactCard", "onCiRepair", "onCommitRequest", "onMonoLaunch",
] as const;

export type BackgroundWrite = (typeof BACKGROUND_WRITES)[number];

const relayed = new Set<string>([...RELAYED_HANDLERS, ...BACKGROUND_WRITES]);

export function isRelayedAction(value: unknown): value is RelayedAction {
  if (typeof value !== "object" || value === null) return false;
  const action = value as Partial<RelayedAction>;
  return (
    typeof action.name === "string" &&
    relayed.has(action.name) &&
    Array.isArray(action.args)
  );
}

/** Asks the owner to run one of its pane handlers for this chat. */
export function relayToOwner(
  chatId: string,
  name: RelayedHandler | BackgroundWrite,
  args: unknown[],
  expectedPaths?: RelayedAction["expectedPaths"],
): Promise<unknown> {
  const action: RelayedAction = { name, args };
  if (expectedPaths) {
    const { cwd, worktreeCwd } = expectedPaths;
    action.expectedPaths = { cwd, worktreeCwd };
  }
  return sendToOwner(chatId, action);
}

/**
 * Has the window that runs the chat make a write of the app's own. Answers
 * "here" when no other window runs the chat (the caller writes it), "there"
 * when the owner took it, and "later" when the owner could not take it now:
 * it is closing, or the chat is on its way to another window.
 */
export async function writeInOwner(
  chatId: string,
  name: BackgroundWrite,
  args: unknown[],
  elsewhere: (chatId: string) => boolean | Promise<boolean>,
): Promise<"here" | "there" | "later"> {
  if (!(await elsewhere(chatId))) return "here";
  try {
    return (await relayToOwner(chatId, name, args)) === true ? "there" : "later";
  } catch {
    return "later";
  }
}

type Handlers = Partial<Record<string, unknown>>;

/**
 * The owner's side: run what a watching window asked for, with the same
 * handlers this window's own pane uses.
 */
export async function runRelayedAction(
  chatId: string,
  action: unknown,
  held: boolean,
  handlers: Handlers,
  current?: Session,
): Promise<unknown> {
  if (!isRelayedAction(action)) throw new Error("Unknown chat action.");
  if (!held) throw new Error("That window no longer has this chat.");
  // The phone hub approved these folders. The owner may have moved the
  // chat since publishing it, even before the next copy reaches the hub.
  const paths = action.expectedPaths;
  if (paths !== undefined && (!paths || !current || current.id !== chatId ||
    paths.cwd !== current.cwd || paths.worktreeCwd !== current.worktreeCwd ||
    current.ephemeral || current.inboxAsk || current.pendingSwitch || current.worktreeRemoved)) {
    throw new Error("Open it on the Mac to answer this chat");
  }
  // Editing the last message rewinds the chat to it. The other window may
  // not have seen the newest turn yet, and would cut that one instead.
  if (action.name === "onSubmit" && (action.args[2] as { resendEdited?: boolean } | undefined)?.resendEdited) {
    throw new Error(EDIT_IN_OWNER);
  }
  const handler = handlers[action.name];
  if (typeof handler !== "function") {
    throw new Error("That is not available for this chat.");
  }
  const result: unknown = await (handler as (...args: unknown[]) => unknown)(
    chatId,
    ...action.args,
  );
  // Only yes or no means anything to the other window.
  return typeof result === "boolean" ? result : null;
}
