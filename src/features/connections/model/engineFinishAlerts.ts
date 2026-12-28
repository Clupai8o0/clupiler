import { useEffect, useRef } from "react";
import { announceSessionFinished } from "../../notifications/model/notifications";
import { claimSharedAlert } from "../../notifications/model/sharedAlerts";
import { engineChatSession, NO_ENGINE_CHATS, type EngineChat } from "./engineChats";

/** The banner (or its sound) for a turn that ended in a chat this computer's
 * engine runs, under the same setting as the window's own chats. `alerts`: this
 * is the window that speaks for what every window sees. */
export function useEngineFinishAlerts(
  chats: readonly EngineChat[],
  openId: string | undefined,
  alerts: boolean | undefined,
): void {
  const last = useRef(NO_ENGINE_CHATS);
  const now = useRef({ openId, alerts });
  now.current = { openId, alerts };
  useEffect(() => {
    const before = new Map(last.current.map((chat) => [chat.id, chat.state]));
    last.current = chats;
    if (!now.current.alerts) return;
    for (const chat of chats) {
      const was = before.get(chat.id);
      // Cut off is not finished, as in the window's own chats.
      if (chat.state !== "idle" || (was !== "running" && was !== "needs")) continue;
      if (!claimSharedAlert(`${chat.id}|finished|${chat.said?.at}`)) continue;
      void announceSessionFinished(engineChatSession(chat), chat.id === now.current.openId);
    }
  }, [chats]);
}
