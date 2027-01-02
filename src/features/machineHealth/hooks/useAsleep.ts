import { useSyncExternalStore } from "react";
import { asleepSessions, isAsleep, subscribeAsleep } from "../../../integrations/harness";

export function useAsleep(chatId: string): boolean {
  return useSyncExternalStore(subscribeAsleep, () => isAsleep(chatId));
}

export function useAsleepSet(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeAsleep, asleepSessions);
}
