/**
 * This window's snoozes, shared between the hook that reads the database and
 * the surfaces that show them.
 */
import type { SessionReminder } from "../../sessions/model/sessionReminders";

let current: readonly SessionReminder[] = [];
const listeners = new Set<() => void>();
let ender: ((sessionId: string, dueAt: number) => void) | undefined;

export function snoozes(): readonly SessionReminder[] {
  return current;
}

export function publishSnoozes(next: readonly SessionReminder[]): void {
  if (next === current || (next.length === 0 && current.length === 0)) {
    return;
  }
  current = next;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function subscribeSnoozes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The hook that owns the database says how a snooze ends. */
export function onEndSnooze(next: (sessionId: string, dueAt: number) => void): () => void {
  ender = next;
  return () => {
    if (ender === next) {
      ender = undefined;
    }
  };
}

/** Ends this snooze only: a newer one for the same chat stays. */
export function endSnooze(sessionId: string, dueAt: number): void {
  ender?.(sessionId, dueAt);
}
