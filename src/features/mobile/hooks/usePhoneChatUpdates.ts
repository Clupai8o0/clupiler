import { useEffect, useEffectEvent } from "react";
import type { Session } from "../../sessions/model/session";
import { subscribeChatOwnership, subscribeViewedChat } from "../../sessions/owner/chatOwnership";

/** Owner updates do not change the shell, so a phone watching it would
 * otherwise miss new messages until something changed in this window. */
export function usePhoneChatUpdates(sessions: readonly Session[], changed: () => void) {
  const ids = sessions.map((session) => session.id).join("\n");
  const wake = useEffectEvent(changed);
  useEffect(() => {
    if (!ids) {
      return;
    }
    const stops = ids.split("\n").map((id) => subscribeViewedChat(id, () => wake()));
    stops.push(subscribeChatOwnership(() => wake()));
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }, [ids]);
}
