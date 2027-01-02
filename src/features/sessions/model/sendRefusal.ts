import type { HarnessEvent } from "../../../integrations/harness/core/types";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";
import { projectName } from "../../../shared/lib/paths";
import { isMonoSession } from "../../monos/model/mono";
import { isAddedHarness } from "./addedAgents";
import { isModelGone, needsModelPick, resolveModel } from "./models";
import { consumeOperatorCommand } from "./operatorCommand";
import { harnessTitle, type Session, type TurnIntent } from "./session";

/**
 * Why a message cannot be sent from this chat right now, as the line the chat
 * shows. Nothing may be stopped or started for a message this refuses: a send
 * after a switch of agent checks it before it stops the old agent's turn.
 */
export function sendRefusal(input: {
  session: Session;
  /** The text as the user sent it. */
  text: string;
  intent: TurnIntent;
  /** Why the chat's login can't be used in this folder, if it can't. */
  accountError?: string;
  /** The chat is in an orchestration run. */
  orchestrating: boolean;
  /** The project lets chats run other chats (an unread policy counts as on). */
  operatorOn: boolean;
}): HarnessEvent | undefined
{
  const { session, intent } = input;
  if (input.accountError) {
    return { type: "session.error", message: input.accountError };
  }
  if (isModelGone(session.harness, session.model)) {
    // It may be back already, such as a rented model turned on again.
    void refreshHarnessCatalogs([session.harness], { force: true });
    return {
      type: "session.error",
      message: `${resolveModel(session.harness, session.model).name} is no longer in ${harnessTitle(session.harness)}'s list of models. Pick another model, then send again.`,
    };
  }
  if (needsModelPick(session.harness, session.model)) {
    return {
      type: "session.error",
      message: `Pick a model for ${harnessTitle(session.harness)} first, then send again.`,
    };
  }
  const submitted = intent === "build" ? "Build approved plan" : input.text;
  if (!consumeOperatorCommand(submitted).matched) {
    return undefined;
  }
  if (
    intent !== "default" ||
    session.orchestrationLeadId ||
    session.inboxAsk ||
    input.orchestrating
  ) {
    return {
      type: "status",
      text: "Use /operator from a regular session turn, outside an orchestration run.",
    };
  }
  // An added agent is a program nobody here has vetted: it never gets the
  // app's own commands, whatever the project or the chat allows.
  if (isAddedHarness(session.harness)) {
    return {
      type: "status",
      text: `${harnessTitle(session.harness)} can't use /operator. Agents you added yourself don't get to run Clupiler.`,
    };
  }
  // The Mono has app access in every turn, without the command.
  if (!isMonoSession(session.id) && !input.operatorOn) {
    return {
      type: "status",
      text: `Operator is off in ${projectName(session.cwd)}. Turn on "Let chats run other chats" in the project's settings.`,
    };
  }
  return undefined;
}
