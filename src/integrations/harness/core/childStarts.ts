import { createStartGate } from "./startGate";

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

/** Takes every start this chat still has waiting out of the line, the way Stop does,
 * so each agent ends it on the path it already has for a stopped start. A start that
 * already has its place goes on: its process took its settings when it began. */
export function cancelWaitingStarts(chatId: string): boolean
{
  let cancelled = false;
  for (const key of gate.waiting()) {
    if (key.split("#", 1)[0] === chatId) {
      cancelled = gate.cancel(key) || cancelled;
    }
  }
  return cancelled;
}

/** Stop can leave a running agent warm. A waiting one has no process to keep. */
export function cancelWaitingStart(key: string): boolean
{
  return gate.cancel(key);
}
