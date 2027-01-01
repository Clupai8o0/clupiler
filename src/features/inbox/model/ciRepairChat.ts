import { sameProjectPath } from "../../projects/model/recents";
import { isPreparingHandoff } from "../../sessions/model/handoff";
import type { Session } from "../../sessions/model/session";
import { viewsChat } from "../../sessions/owner/chatOwnership";
import { relayToOwner } from "../../sessions/owner/viewedChat";
import type { Submit } from "../../sessions/runtime/chatTurns";
import type { CiRepairRequest } from "./ciRepair";
import { trackCiRepair } from "./ciRepairTracking";

export function isCiRepairRequest(value: unknown): value is CiRepairRequest {
  if (!value || typeof value !== "object") {
    return false;
  }
  const { text, prompt, target } = value as Partial<CiRepairRequest>;
  return typeof text === "string" && typeof prompt === "string" &&
    !!target && typeof target.repo === "string" && Number.isSafeInteger(target.number) &&
    target.number > 0 && typeof target.headOid === "string" &&
    Array.isArray(target.checks) && target.checks.length > 0 &&
    target.checks.every((check) =>
      !!check && typeof check.name === "string" && typeof check.workflow === "string" &&
      (check.url === null || typeof check.url === "string"),
    );
}

export function checkRepairChat(
  session: Session | undefined,
  cwd: string,
  acrossWindows: boolean,
): asserts session is Session {
  if (session && (session.inboxAsk || session.orchestrationLeadId || !sameProjectPath(session.cwd, cwd))) {
    throw new Error("Choose a chat from this project.");
  }
  // A relayed repair needs its own turn. A queue edit could hold the repair
  // until only its short display text is sent into an earlier turn.
  if (!session || session.busy || (acrossWindows && (session.runtimeBusy || session.queuedMessages?.length)) ||
      session.pendingSwitch || isPreparingHandoff(session)) {
    throw new Error("This chat is busy. Choose another chat or start a new one.");
  }
}

/** The completion callback must live in the same window as the turn. */
export function startCiRepair(
  sessionId: string,
  cwd: string,
  request: CiRepairRequest,
  submit: Submit,
) {
  return trackCiRepair(cwd, request, sessionId, (settle) =>
    submit(sessionId, request.text, [], {
      ciRepair: request,
      noteCard: undefined,
      handoffCard: undefined,
      onSettled: (outcome) => settle(outcome.status),
    }),
  );
}

export async function requestCiRepair(
  sessionId: string,
  cwd: string,
  request: CiRepairRequest,
  submit: Submit,
) {
  if (!viewsChat(sessionId)) {
    return startCiRepair(sessionId, cwd, request, submit);
  }
  if (await relayToOwner(sessionId, "onCiRepair", [cwd, request]) !== true) {
    throw new Error("Could not start this fix. Choose another chat and try again.");
  }
}
