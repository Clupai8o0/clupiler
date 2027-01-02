import { sessionDisplayTitle, type Session } from "../../sessions/model/session";
import type { HealthChat } from "./healthRows";
import { canMeasureChat, type SleepChatDeps } from "./sleepChat";

export function healthChats(
  sessions: readonly Session[],
  sleep: SleepChatDeps,
  asleep: ReadonlySet<string>,
  supported = true,
): HealthChat[] {
  return sessions.map(({ id, title, harness }) => ({
    id,
    title: sessionDisplayTitle(title, harness),
    state: asleep.has(id) ? "asleep" : sleep.isWorking(id) ? "working" : "idle",
    measured: supported && canMeasureChat(id, sleep),
  }));
}
