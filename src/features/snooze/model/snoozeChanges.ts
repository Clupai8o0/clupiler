import type { SessionReminder } from "../../sessions/model/sessionReminders";

/** By session id: the new due time, or null when the snooze is ending. */
export type SnoozeChanges = Map<string, { dueAt: number | null }>;

/** The stored snoozes with the changes not yet written laid over them. */
export function overlaySnoozes(
  stored: readonly SessionReminder[],
  changes: SnoozeChanges,
): SessionReminder[] {
  const out = stored.filter((item) => !changes.has(item.sessionId));
  for (const [sessionId, { dueAt }] of changes) {
    if (dueAt === null) {
      continue;
    }
    const known = stored.find((item) => item.sessionId === sessionId);
    // A first snooze has no name or project until the database is read again.
    out.push({ title: "", harness: "codex", cwd: "", ...known, sessionId, dueAt, firedAt: null });
  }
  return out.sort((a, b) => a.dueAt - b.dueAt);
}
