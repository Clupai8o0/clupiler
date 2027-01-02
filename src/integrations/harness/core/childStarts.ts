import { createStartGate, StartRefused } from "./startGate";

type PickChat = (chatId: string) => boolean;
let pick: PickChat | null = null;

export const gate = createStartGate(undefined, {
  first: (key) => pick?.(key.split("#", 1)[0]) ?? false,
});

export function setStartFirst(next: PickChat | null): void
{
  pick = next;
}

export function waitingStarts(): string[]
{
  return gate.waiting();
}

/** Fails every start this chat still has waiting for a place. A start that
 * already has its place goes on: its process took its settings when it began. */
export function refuseWaitingStarts(chatId: string, why: string): boolean
{
  let refused = false;
  for (const key of gate.waiting()) {
    if (key.split("#", 1)[0] === chatId) {
      refused = gate.cancel(key, new StartRefused(why)) || refused;
    }
  }
  return refused;
}

/** Stop can leave a running agent warm. A waiting one has no process to keep. */
export function cancelWaitingStart(key: string): boolean
{
  return gate.cancel(key);
}
