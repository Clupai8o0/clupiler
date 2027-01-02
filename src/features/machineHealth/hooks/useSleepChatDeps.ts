import { useMemo, type RefObject } from "react";
import { sessionChildHarnesses } from "../../sessions/model/handoff";
import { sessionWorking } from "../../sessions/model/modelRuns";
import type { Session } from "../../sessions/model/session";
import { chatRuntime } from "../../sessions/runtime/chatTurns";
import type { SleepChatDeps } from "../model/sleepChat";

export function useSleepChatDeps(
  sessions: RefObject<readonly Session[]>,
  engineChats: RefObject<readonly { id: string }[]>,
  stop: SleepChatDeps["stop"],
): SleepChatDeps {
  // A menu can stay open through a turn. Stop and each wait need the latest chat.
  return useMemo<SleepChatDeps>(() => {
    const find = (id: string) => sessions.current.find((chat) => chat.id === id);
    return {
      harnessOf: (id) => {
        const chat = find(id);
        // During a handoff Stop would reach both agents, including the outgoing one.
        return chat && sessionChildHarnesses(chat).length === 1 ? chat.harness : undefined;
      },
      cwdOf: (id) => find(id)?.cwd,
      isEngineChat: (id) => engineChats.current.some((chat) => chat.id === id),
      isWorking: (id) => {
        const chat = find(id);
        return !!chat && sessionWorking(chat, Date.now());
      },
      stop: (id) => {
        // A runtime can show idle before its last attempt to stop the agent ends.
        const runtime = chatRuntime(id, find(id));
        const idle = stop(id);
        return runtime ? Promise.resolve(idle).then(() => runtime.stopped()) : idle;
      },
    };
  }, [sessions, engineChats, stop]);
}
