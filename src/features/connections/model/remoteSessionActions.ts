import type { Attachment, ComposerTurnOptions, PlanBuildTarget } from "../../sessions/model/session";
import type { ApprovalDecision, UserQuestionReply } from "../../../integrations/harness";
import type { SubmissionAcceptance } from "../../../app/model/submissionAcceptance";

/**
 * A chat something else runs, acted on from this window. A yes or no that
 * comes as a promise is the answer of whoever runs the chat.
 */
export type RemoteActions = {
  buildPlan: (blockId: string, target?: PlanBuildTarget) => void;
  submit: (text: string, attachments: Attachment[], options?: ComposerTurnOptions) => SubmissionAcceptance | void;
  saveDraft: (
    text: string,
    attachments: Attachment[],
    appRequestId?: string,
  ) => SubmissionAcceptance | void;
  stop: () => void | Promise<void>;
  compact: () => boolean;
  approve: (requestId: number, decision: ApprovalDecision) => void;
  answer: (requestId: number, reply: UserQuestionReply) => void;
  /** The pane only watches a chat another window runs: it says yes at once,
   *  before that window has answered. */
  watching?: true;
};

const actions = new Map<string, RemoteActions>();

export function registerRemoteSessionActions(shellId: string, value: RemoteActions) {
  actions.set(shellId, value);
  return () => {
    if (actions.get(shellId) === value) actions.delete(shellId);
  };
}

export function buildRemotePlan(shellId: string, blockId: string, target?: PlanBuildTarget) {
  actions.get(shellId)?.buildPlan(blockId, target);
}

export function remoteSessionActions(shellId: string): RemoteActions | undefined {
  return actions.get(shellId);
}
