import { useEffect, useEffectEvent, useState } from "react";
import { asleepSessions, subscribeAsleep } from "../../../integrations/harness/core/asleep";
import { liveAgentKeys, pidForSession } from "../../../integrations/harness/core/child";
import { readSmokeConfig } from "../../../platform/smoke/driver";
import { powerSaving } from "../../power/model/powerMode";
import { sessionDisplayTitle } from "../../sessions/model/session";
import type { SessionStateStore } from "../../sessions/model/sessionStateStore";
import { pendingRewindNotes } from "../../sessions/model/turnHistory";
import { runsChat } from "../../sessions/owner/chatOwnership";
import { KILL_WAIT_MS, runtimeFor } from "../../sessions/runtime/appRuntimes";
import { loadBreakerSetting } from "../../settings/model/settings";
import { holdForBreaker, startBreaker, type BreakerTrip } from "../model/breakerLoop";
import { breakerNote } from "../model/breakerMessage";
import { chatIdOfChild } from "../model/healthRows";
import { readProcesses, readTotalMemory } from "../model/processes";
import { sleepChat, type SleepChatDeps } from "../model/sleepChat";

function smokeCap() {
  try {
    const value = Number(localStorage.getItem("monocode.smoke.breakerCapBytes"));
    return Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function useBreaker(store: SessionStateStore, sleep: SleepChatDeps) {
  const [notices, setNotices] = useState<(BreakerTrip & { id: string })[]>([]);
  // The runtime can wait for a reply before it asks the child to exit.
  const stopAndSleep = useEffectEvent((id: string) => sleepChat(id, sleep, KILL_WAIT_MS + 10_000));

  useEffect(() => {
    let smoke = false;
    void readSmokeConfig().then((config) => { smoke = config != null; });

    // The process list covers every window. Check ownership again after the read.
    const owned = () => new Set(liveAgentKeys().map(chatIdOfChild).filter(runsChat));
    const loop = startBreaker({
      readProcesses,
      totalMemoryBytes: readTotalMemory,
      hasAgents: () => owned().size > 0,
      chats: (processes) => {
        const ids = owned();
        // A tool can outlive the agent being measured. Never stop its replacement.
        const roots = new Set(processes.filter((row) =>
          row.agent && pidForSession(row.sessionId) === row.pid,
        ).map((row) => row.sessionId));
        for (const row of processes) {
          if (!roots.has(row.sessionId)) {
            ids.delete(chatIdOfChild(row.sessionId));
          }
        }
        return store.snapshot().filter(({ id }) => ids.has(id)).map((chat) => ({
          id: chat.id, title: sessionDisplayTitle(chat.title, chat.harness),
        }));
      },
      setting: loadBreakerSetting,
      lowPower: powerSaving,
      capOverrideBytes: () => smoke ? smokeCap() : undefined,
      stopAndSleep,
      onStopping: (id, stopping) => holdForBreaker(runtimeFor(id), stopping),
      tell(trip) {
        const id = crypto.randomUUID();
        const { chatId, memoryBytes, capBytes } = trip;
        store.update((chats) => chats.map((chat) => chat.id !== chatId ? chat : {
          ...chat,
          blocks: [...chat.blocks, { id, role: "system", notice: "interrupt", text: breakerNote(trip) }],
          pendingRewindNotes: [...pendingRewindNotes(chat), { kind: "memory", memoryBytes, capBytes }],
        }));
        setNotices((current) => [...current, { ...trip, id }]);
      },
    });
    let asleep = asleepSessions();
    const unsubscribe = subscribeAsleep(() => {
      const next = asleepSessions();
      for (const id of asleep) {
        if (!next.has(id)) {
          loop.woke(id);
        }
      }
      asleep = next;
    });
    return () => {
      unsubscribe();
      loop.stop();
    };
  }, [store]);

  function dismiss(id: string) {
    setNotices((current) => current.filter((notice) => notice.id !== id));
  }

  return { notices, dismiss };
}
