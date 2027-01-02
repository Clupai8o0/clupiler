/**
 * This window's snoozes, shared between the hook that reads the database and
 * the surfaces that show them.
 */
import type { SessionReminder } from "../../sessions/model/sessionReminders";

let current: readonly SessionReminder[] = [];
const listeners = new Set<() => void>();
let ender: ((sessionId: string, dueAt: number) => void) | undefined;
let restorer: ((sessionId: string, dueAt: number) => void) | undefined;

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

/** The person picked this chat in the list, which ends its snooze, due or not. */
export function endSnoozeOf(sessionId: string): void {
  const record = current.find((item) => item.sessionId === sessionId);
  if (record) {
    endSnooze(record.sessionId, record.dueAt);
  }
}

/** When this chat's snooze ends, if it has one. */
export function snoozedUntil(sessionId: string): number | undefined {
  return current.find((item) => item.sessionId === sessionId)?.dueAt;
}

/** The hook that owns the database says how a snooze is put back. */
export function onRestoreSnooze(next: (sessionId: string, dueAt: number) => void): () => void {
  restorer = next;
  return () => {
    if (restorer === next) {
      restorer = undefined;
    }
  };
}

/** Archiving a chat deletes its snooze. Undoing that archive puts it back. */
export function restoreSnooze(sessionId: string, dueAt: number): void {
  restorer?.(sessionId, dueAt);
}
