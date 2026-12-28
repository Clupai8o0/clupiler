import { useEffect, useRef } from "react";
import { announceSessionFinished } from "../../notifications/model/notifications";
import { claimSharedAlert } from "../../notifications/model/sharedAlerts";
import { engineChatSession, NO_ENGINE_CHATS, type EngineChat } from "./engineChats";

/** While the alerting window changes, both can see a turn end as the one that
 * does not alert. The new one still sends what is this recent. */
const HANDOVER_MS = 10_000;

/** The banner (or its sound) for a turn that ended in a chat this computer's
 * engine runs, under the same setting as the window's own chats. `alerts`: this
 * is the window that speaks for what every window sees. */
export function useEngineFinishAlerts(
  chats: readonly EngineChat[],
  openId: string | undefined,
  alerts: boolean | undefined,
): void {
  const last = useRef(NO_ENGINE_CHATS);
  const ended = useRef(new Map<string, { chat: EngineChat; at: number }>());
  const open = useRef(openId);
  open.current = openId;
  useEffect(() => {
    const before = new Map(last.current.map((chat) => [chat.id, chat.state]));
    last.current = chats;
    for (const chat of chats) {
      const was = before.get(chat.id);
      // Cut off is not finished, as in the window's own chats.
      if (chat.state !== "idle") ended.current.delete(chat.id);
      else if (was === "running" || was === "needs") ended.current.set(chat.id, { chat, at: Date.now() });
    }
    const listed = new Set(chats.map(({ id }) => id));
    for (const [id, { at }] of ended.current) {
      if (!listed.has(id) || Date.now() - at > HANDOVER_MS) ended.current.delete(id);
    }
    if (!alerts) return;
    for (const { chat } of ended.current.values()) {
      if (!claimSharedAlert(`${chat.id}|finished|${chat.said?.at}`)) continue;
      void announceSessionFinished(engineChatSession(chat), chat.id === open.current);
    }
    ended.current.clear();
  }, [chats, alerts]);
}
