import type { Attachment, Session } from "../../sessions/model/session";
import { viewedChatState, viewsChat } from "../../sessions/owner/chatOwnership";
import { chatAsRun, NO_OWNER_COPY } from "../../sessions/owner/chatWrite";
import { answersLate, relayToOwner } from "../../sessions/owner/viewedChat";
import type { SubmitOptions } from "../../sessions/runtime/chatTurns";

export { NO_OWNER_COPY };

/** Background lists and the final check before an archive cannot wait on
 * one chat. Leave it out or refuse if its first copy is still on the way. */
export function phoneSnapshot(mine: Session): Session | undefined {
  if (!viewsChat(mine.id)) {
    return mine;
  }
  const copy = viewedChatState(mine.id) as Session | undefined;
  return copy?.id === mine.id ? copy : undefined;
}

export async function phoneChat(id: string, mine: Session | undefined): Promise<Session> {
  const chat = await chatAsRun(id, mine);
  if (!chat) {
    throw new Error(viewsChat(id) ? NO_OWNER_COPY : "Session is no longer available");
  }
  return chat;
}

export const LATE_ANSWER =
  "The Mac has not confirmed this message yet. It may still go through: check the chat before sending it again.";

/** An open pane accepts as soon as it passes a message on. The phone clears
 * its draft on success, so it needs the owner's receipt even with a pane.
 * An owner that took the message and answers late has not refused it: that
 * fails in its own words, since "try again" would send the message twice. */
export function sendPhoneMessageToOwner(
  id: string,
  text: string,
  attachments: Attachment[],
  options: Pick<SubmitOptions, "appRequestId" | "followsUp" | "intent" | "followUpBehavior">,
  expectedPaths?: Pick<Session, "cwd" | "worktreeCwd">,
) {
  return relayToOwner(id, "onSend", [text, attachments, options], expectedPaths).then(
    (answer) => answer === true,
    (error: unknown) => {
      if (answersLate(error)) {
        throw new Error(LATE_ANSWER);
      }
      return false;
    },
  );
}
