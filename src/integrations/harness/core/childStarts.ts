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

/** Stop can leave a running agent warm. A waiting one has no process to keep. */
export function cancelWaitingStart(key: string): boolean
{
  return gate.cancel(key);
}
