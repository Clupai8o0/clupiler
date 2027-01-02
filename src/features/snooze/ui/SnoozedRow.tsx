import type { ReactNode } from "react";
import { formatReminderTime, type SessionReminder } from "../../sessions/model/sessionReminders";

/** A row in the Snoozed group: the chat, when it returns, and Unsnooze. */
export function SnoozedRow({
  record,
  active,
  onUnsnooze,
  children,
}: {
  /** Absent for a row of another group, which stays as it is. */
  record: SessionReminder | undefined;
  /** Already on screen, so a click does not change the shown chat. */
  active: boolean;
  onUnsnooze?: (sessionIds: readonly string[]) => void;
  children: ReactNode;
}) {
  if (!record) {
    return children;
  }
  const unsnooze = () => onUnsnooze?.([record.sessionId]);
  return (
    <>
      <div
        onClickCapture={(event) => {
          // Opening ends the snooze; the shown chat has no change to see.
          if (active && !event.metaKey && !event.shiftKey && !event.ctrlKey) {
            unsnooze();
          }
        }}
      >
        {children}
      </div>
      <div className="flex items-center gap-2 px-2 pb-1 text-[11px] text-content/50">
        <span className="min-w-0 flex-1 truncate">Back {formatReminderTime(record.dueAt)}</span>
        <button
          type="button"
          data-unsnooze=""
          onClick={unsnooze}
          className="shrink-0 rounded px-1.5 py-0.5 hover:bg-content/10 hover:text-content"
        >
          Unsnooze
        </button>
      </div>
    </>
  );
}
