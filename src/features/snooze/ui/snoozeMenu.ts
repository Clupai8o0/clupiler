import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import {
  formatReminderTime,
  reminderTime,
  type SessionReminder,
} from "../../sessions/model/sessionReminders";
import { sessionReminderPresets } from "../../sessions/ui/sessionReminderPresets";

/** Smoke runs seed this with seconds, so they need not wait an hour. */
export const SMOKE_SNOOZE_KEY = "monocode.smoke.snoozeSeconds";

function smokeSeconds(): number {
  try {
    const seconds = Number(localStorage.getItem(SMOKE_SNOOZE_KEY));
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

export function snoozeChoices(now = new Date()) {
  const seconds = smokeSeconds();
  return [
    ...sessionReminderPresets(now),
    { kind: "item" as const, id: "reminder:pick", label: "Pick a time…" },
    ...(seconds
      ? [{ kind: "item" as const, id: "reminder:smoke", label: "Smoke test: a few seconds" }]
      : []),
  ];
}

type SetSnooze = (sessionIds: readonly string[], dueAt: number) => void;

/** The chats waiting for a picked time. */
let picking: { sessionIds: readonly string[]; set: SetSnooze } | null = null;
const listeners = new Set<() => void>();

export function snoozePick() {
  return picking;
}

export function subscribeSnoozePick(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setSnoozePick(next: typeof picking): void {
  picking = next;
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Acts on a menu id from `snoozeChoices`, or on Unsnooze. */
export function runSnoozeChoice(
  id: string,
  sessionIds: readonly string[],
  set: SetSnooze | undefined,
  cancel?: (sessionIds: readonly string[]) => void,
): void {
  if (id === "reminder:cancel") {
    cancel?.(sessionIds);
    return;
  }
  if (!set) {
    return;
  }
  if (id === "reminder:pick") {
    setSnoozePick({ sessionIds, set });
    return;
  }
  const seconds = smokeSeconds();
  const dueAt = id === "reminder:smoke"
    ? seconds ? Date.now() + seconds * 1000 : null
    : reminderTime(id);
  if (dueAt != null) {
    set(sessionIds, dueAt);
  }
}

/** A session menu's two entries: Unsnooze (when there is one) and Snooze. */
export function snoozeMenuItems(
  reminders: readonly SessionReminder[],
  sessionIds: readonly string[],
  canSet: boolean,
  canCancel: boolean,
  /** False for a chat kept by the engine or another machine: it has no row here to snooze. */
  local: (sessionId: string) => boolean = () => true,
): { unsnooze: ExplorerMenuItem[]; snooze: ExplorerMenuItem } {
  const times = [
    ...new Set(
      reminders.filter((item) => sessionIds.includes(item.sessionId)).map((item) => item.dueAt),
    ),
  ];
  return {
    unsnooze: canCancel && times.length > 0
      ? [
          {
            kind: "item",
            id: "reminder:cancel",
            label: "Unsnooze",
            description: times.length === 1 ? formatReminderTime(times[0]!) : "Several return times",
          },
          { kind: "sep" },
        ]
      : [],
    snooze: {
      kind: "item",
      id: "reminder",
      label: "Snooze",
      disabled: !canSet || !sessionIds.every(local),
      submenu: snoozeChoices(),
    },
  };
}
