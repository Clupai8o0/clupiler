import { createStartGate } from "./startGate";

type PickChat = (chatId: string) => boolean;
let pick: PickChat | null = null;

// Chats whose agents may not start for now, and who to tell when one is turned away.
const turnedAway = new Map<string, () => void>();

function chatOf(key: string): string
{
  return key.split("#", 1)[0];
}

export const gate = createStartGate(undefined, {
  first: (key) => pick?.(chatOf(key)) ?? false,
  refuse: (key) => {
    const told = turnedAway.get(chatOf(key));
    told?.();
    return !!told;
  },
});

export function setStartFirst(next: PickChat | null): void
{
  pick = next;
}

export function waitingStarts(): string[]
{
  return gate.waiting();
}

/** Until `allowStarts`, no agent of this chat starts. A start waiting for a place
 * leaves the line the way Stop takes it out, and one that asks later is turned away,
 * so each agent ends it on the path it already has for a stopped start. A start that
 * already has its place goes on. */
export function refuseStarts(chatId: string, onRefused: () => void): void
{
  turnedAway.set(chatId, onRefused);
  for (const key of gate.waiting()) {
    if (chatOf(key) === chatId && gate.cancel(key)) {
      onRefused();
    }
  }
}

export function allowStarts(chatId: string): void
{
  turnedAway.delete(chatId);
}

/** Stop can leave a running agent warm. A waiting one has no process to keep. */
export function cancelWaitingStart(key: string): boolean
{
  return gate.cancel(key);
}
