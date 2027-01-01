import type { SubmissionAcceptance } from "../../../app/model/submissionAcceptance";
import { remoteProjectFor } from "../../connections/model/remoteProjects";
import type { CiRepairRequest } from "../../inbox/model/ciRepair";
import type { NoteComposerCard } from "../../notes";
import { orchestrator, type ControlOutcome } from "../../orchestration/model/orchestration";
import type { OrchestrationProposal } from "../../orchestration/model/orchestrationPlan";
import type { FollowUpBehavior } from "../../settings/model/settings";
import { isPreparingHandoff, type HandoffComposerCard } from "../model/handoff";
import type {
  Attachment,
  Block,
  ComposerTurnOptions,
  PlanBuildTarget,
  QueuedMessage,
  SecondOpinionMeta,
  Session,
} from "../model/session";
import { viewsChat } from "../owner/chatOwnership";
import { owningRuntime, runtimeOutgoing, usesSessionRuntime } from "./appRuntimes";
import type { TurnSink } from "./runtimeTypes";

// What a send carries besides its words, and who runs a chat's turns. Shared
// by the app shell and the hooks that hold a chat's turn code.

export type SubmitOptions = ComposerTurnOptions & {
  ciRepair?: CiRepairRequest;
  /** Saved alongside the user turn; does not replace the submitted prompt. */
  ciContext?: string;
  secondOpinion?: SecondOpinionMeta;
  followUpBehavior?: FollowUpBehavior;
  noteCard?: NoteComposerCard;
  handoffCard?: HandoffComposerCard;
  planBlockId?: string;
  buildTarget?: PlanBuildTarget;
  managed?: boolean;
  orchestrationRetry?: OrchestrationProposal;
  appRequestId?: string;
  /** The project and access checked by the window passing on a CLI or MCP send. */
  appTarget?: QueuedMessage["appTarget"];
  habitTurn?: Session["habitTurn"];
  continuation?: boolean;
  resumeFromLimit?: boolean;
  /** An app request that may arrive mid-turn, steering or queuing as one typed here would. */
  followsUp?: boolean;
  monoSessionCompletion?: Block["monoSessionCompletion"];
  /** A Mono message whose bubble is already in the chat: the turn that
   * takes it fills that bubble in. Set by the session runtime's start. */
  monoBubble?: QueuedMessage;
  onSettled?: (outcome: ControlOutcome) => void;
  /**
   * Whether the caller waits for the outcome. Set by the session runtime,
   * whose turns always have an `onSettled` of its own.
   */
  awaited?: boolean;
  /** Generate a fresh title even when this is not the session's first turn. */
  refreshTitle?: boolean;
  /** Internal guard for the retry after resolving a renamed project. */
  projectLocationReady?: boolean;
  /** Set only by the session runtime when it starts a turn it owns. */
  runtimeTurn?: TurnSink;
};

export type Submit = (
  sessionId: string,
  text: string,
  attachments?: Attachment[],
  options?: SubmitOptions,
) => SubmissionAcceptance;

/** Whether the chat's turns run on its SessionRuntime now: a local chat, a
 * Mono included. A runtime made for the agent or account the chat has moved
 * away from is not the chat's: the next send makes the new agent's. A turn
 * that is preparing its handoff keeps its runtime through being busy. */
export function runtimeEligible(session: Session): boolean {
  return (
    !runtimeOutgoing(session) &&
    !isPreparingHandoff(session) &&
    usesSessionRuntime(session, runsElsewhere(session))
  );
}

/** Whether something else runs this chat: a remote engine, or another window
 * of this app. This window then only passes on what is done here. */
export function runsElsewhere(session: Session): boolean {
  return !!remoteProjectFor(session.cwd) || viewsChat(session.id);
}

/** The chat's runtime, unless the chat has moved to a provider without one. */
export function chatRuntime(sessionId: string, session: Session | undefined) {
  return owningRuntime(sessionId, !!session && runtimeEligible(session));
}

/**
 * Whether a turn that stopped for more effort is sent on. An orchestrator
 * worker's turn is settled by its run, and a remote host takes settings only
 * from its picker, so a send-on there would run at the old level.
 */
export function takesSendOn(session: Session): boolean {
  return (
    !orchestrator.submissionError(session.id) &&
    !runsElsewhere(session) &&
    // Stop was pressed as the turn finished by itself: the stop wins.
    chatRuntime(session.id, session)?.snapshot().phase !== "stopping"
  );
}

/**
 * Whether a turn's work has to be done before it ends, so it may not stop for
 * more effort: whoever waits for it (an automation, a CI repair, an
 * orchestrator worker) gets its outcome when it ends, and a plan is marked
 * built then.
 */
export function finishesInTurn(sessionId: string, options?: SubmitOptions): boolean {
  return (
    options?.intent === "build" ||
    (options?.awaited ?? !!options?.onSettled) ||
    !!options?.ciRepair ||
    !!orchestrator.submissionError(sessionId)
  );
}
