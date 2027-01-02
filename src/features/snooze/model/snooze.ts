/**
 * Snoozing a chat: it leaves the session list until its time, then comes back
 * and lights "needs you" once. A snooze is a row in the reminders table.
 *
 * Pure: no React, no Tauri, no storage. Callers pass the clock in.
 */
import type { NeedsItem, NeedsKind } from "../../needsYou/model/needsYou";

export type SnoozeRecord = {
  sessionId: string;
  dueAt: number;
  firedAt: number | null;
  /** The chat's project, for a chat this window has not loaded. */
  cwd: string;
};

/** `snoozed`: waiting for its time. `back`: due, or already announced. */
export type SnoozeState = "none" | "snoozed" | "back";

export function snoozeState(
  record: Pick<SnoozeRecord, "dueAt" | "firedAt"> | undefined,
  now: number,
): SnoozeState {
  if (!record) {
    return "none";
  }
  return record.firedAt !== null || record.dueAt <= now ? "back" : "snoozed";
}

/** A snoozed chat stays in the list while it works or asks for something. */
export function rowHidden(
  record: Pick<SnoozeRecord, "dueAt" | "firedAt"> | undefined,
  now: number,
  chat: { needs: NeedsKind | undefined; working: boolean },
): boolean {
  return snoozeState(record, now) === "snoozed" && !chat.needs && !chat.working;
}

export function snoozeNeeds(records: readonly SnoozeRecord[], now: number): NeedsItem[] {
  return records
    .filter((record) => snoozeState(record, now) === "back")
    .map((record) => ({
      key: `${record.sessionId}|snooze|${record.dueAt}`,
      sessionId: record.sessionId,
      projectPath: record.cwd,
      kind: "snooze",
    }));
}

/** The chats the list leaves out, the soonest to return first. */
export function hiddenSnoozeIds(
  records: readonly Pick<SnoozeRecord, "sessionId" | "dueAt" | "firedAt">[],
  now: number,
  chat: (sessionId: string) => { needs: NeedsKind | undefined; working: boolean },
): Set<string> {
  return new Set(
    records
      .filter((record) => rowHidden(record, now, chat(record.sessionId)))
      .sort((a, b) => a.dueAt - b.dueAt)
      .map((record) => record.sessionId),
  );
}
