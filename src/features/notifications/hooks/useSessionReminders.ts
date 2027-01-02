import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { message } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  loadNotificationsEnabled,
  NOTIFICATIONS_CHANGE_EVENT,
  NOTIFICATIONS_KEY,
} from "../model/notifications";
import {
  loadSoundsEnabled,
  SOUNDS_CHANGE_EVENT,
  SOUNDS_KEY,
} from "../../settings/model/sounds";
import {
  getProjectNotificationRule,
  subscribeNotificationPreferences,
} from "../model/notificationPreferences";
import { knownNotificationProject } from "../model/notificationProjects";
import {
  clearReminders,
  listReminders,
  REMINDER_OPEN,
  REMINDERS_CHANGED,
  setReminders,
  type ReminderTarget,
  type SessionReminder,
} from "../../sessions/model/sessionReminders";
import { onEndSnooze, onRestoreSnooze, publishSnoozes } from "../../snooze/model/snoozeStore";
import { overlaySnoozes, type SnoozeChanges } from "../../snooze/model/snoozeChanges";

export function useSessionReminders(
  onOpenSession: (sessionId: string) => Promise<void>,
  ensureSaved: (sessionIds: readonly string[]) => Promise<void>,
  openSessionIds: readonly string[],
  enabled = true,
) {
  const [reminders, setItems] = useState<SessionReminder[]>([]);
  const [now, setNow] = useState(Date.now);
  const nowRef = useRef(now);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef(error);
  errorRef.current = error;
  const [, refreshPolicy] = useReducer((revision: number) => revision + 1, 0);
  const revision = useRef(0);
  const configurationRevision = useRef(0);
  const configurationQueue = useRef<Promise<void>>(Promise.resolve());
  const remindersRef = useRef(reminders);
  remindersRef.current = reminders;
  /** Changes on their way to the database; the list shows them at once. */
  const changes = useRef<SnoozeChanges>(new Map());
  const callbacks = useRef({ onOpenSession, ensureSaved });
  callbacks.current = { onOpenSession, ensureSaved };
  /** The last write asked for each chat, so a snooze and a quick unsnooze land in order. */
  const tails = useRef(new Map<string, Promise<void>>());

  const configure = useCallback(async () => {
    const request = ++configurationRevision.current;
    // Native preferences are global state. Keep writes ordered and skip queued
    // snapshots superseded by another window event or a newer project policy.
    const pending = configurationQueue.current
      .catch(() => {})
      .then(async () => {
        if (request !== configurationRevision.current) return;
        await invoke("reminder_configure", {
          preferences: {
            notificationsEnabled: loadNotificationsEnabled(),
            sound: loadSoundsEnabled(),
            projectRules: Object.fromEntries(
              remindersRef.current.flatMap((reminder) => {
                const project = knownNotificationProject(reminder.cwd);
                return project
                  ? [
                      [
                        reminder.sessionId,
                        getProjectNotificationRule(project.id, "reminders"),
                      ],
                    ]
                  : [];
              }),
            ),
          },
        });
      });
    configurationQueue.current = pending;
    try {
      await pending;
    } catch (error) {
      if (request === configurationRevision.current) throw error;
    }
  }, []);

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const stored = await listReminders();
      if (request !== revision.current) return;
      const items = overlaySnoozes(stored, changes.current);
      // A read that finds nothing new must not redraw the window.
      if (JSON.stringify(items) !== JSON.stringify(remindersRef.current)) {
        remindersRef.current = items;
        setItems(items);
      }
      // The clock only moves when a snooze has come due since it was last read.
      const at = Date.now();
      if (items.some((item) => (item.dueAt <= at) !== (item.dueAt <= nowRef.current))) {
        nowRef.current = at;
        setNow(at);
      }
      if (errorRef.current !== null) setError(null);
      await configure();
    } catch (error) {
      if (request === revision.current) setError(String(error));
    }
  }, [configure]);

  const report = (error: unknown) => {
    void message(String(error), { title: "Snooze", kind: "error" });
  };

  /** Redraws with the change, then writes it. A failed write reads back. */
  const apply = useCallback(
    async (ids: readonly string[], dueAt: number | null, write: () => Promise<void>) => {
      const change = { dueAt };
      for (const id of ids) changes.current.set(id, change);
      remindersRef.current = overlaySnoozes(remindersRef.current, changes.current);
      setItems(remindersRef.current);
      const settle = () => {
        for (const id of ids) {
          if (changes.current.get(id) === change) changes.current.delete(id);
        }
      };
      const earlier = ids.flatMap((id) => tails.current.get(id) ?? []);
      const turn = Promise.all(earlier).then(write);
      const tail = turn.catch(() => {});
      for (const id of ids) tails.current.set(id, tail);
      try {
        await turn;
        settle();
        await refresh();
      } catch (error) {
        settle();
        await refresh();
        report(error);
      } finally {
        for (const id of ids) {
          if (tails.current.get(id) === tail) tails.current.delete(id);
        }
      }
    },
    [refresh],
  );

  const schedule = useCallback(
    async (ids: readonly string[], dueAt: number) => {
      if (!enabled) return;
      await apply(ids, dueAt, async () => {
        await callbacks.current.ensureSaved(ids);
        await setReminders(ids, dueAt);
      });
    },
    [apply, enabled],
  );

  const cancel = useCallback(
    async (ids: readonly string[], expectedDueAt?: number) => {
      if (!enabled) return;
      await apply(ids, null, () => clearReminders(ids, expectedDueAt));
    },
    [apply, enabled],
  );

  const dismissDue = useCallback(
    async (sessionId: string) => {
      const reminder = remindersRef.current.find(
        (item) => item.sessionId === sessionId && item.dueAt <= Date.now(),
      );
      if (!reminder) return;
      await cancel([sessionId], reminder.dueAt);
    },
    [cancel],
  );

  const openHere = useCallback(
    async (reminder: ReminderTarget) => {
      try {
        await callbacks.current.onOpenSession(reminder.sessionId);
        // An old notification must never clear a newer reminder for this session.
        await clearReminders([reminder.sessionId], reminder.dueAt);
        await refresh();
      } catch (error) {
        report(error);
      }
    },
    [refresh],
  );

  useEffect(() => {
    if (!enabled) {
      // Reminders scheduled before the switch went off must not fire natively.
      void invoke("reminder_configure", {
        preferences: {
          notificationsEnabled: false,
          sound: false,
          projectRules: {},
        },
      }).catch((error) => setError(String(error)));
      return;
    }
    let disposed = false;
    const subscriptions: Array<() => void> = [];
    const configureCurrent = () => {
      refreshPolicy();
      void configure().catch((error) => {
        if (!disposed) setError(String(error));
      });
    };
    const takeOpen = async () => {
      if (disposed) return;
      try {
        const request = await invoke<ReminderTarget | null>(
          "reminder_take_open",
        );
        if (request && !disposed) await openHere(request);
      } catch (error) {
        if (!disposed) setError(String(error));
      }
    };
    const subscribe = async (event: string, handler: () => void) => {
      const unlisten = await listen(event, handler);
      if (disposed) unlisten();
      else subscriptions.push(unlisten);
    };
    void (async () => {
      try {
        await Promise.all([
          subscribe(REMINDERS_CHANGED, () => {
            void refresh();
          }),
          subscribe(REMINDER_OPEN, () => {
            void takeOpen();
          }),
        ]);
        if (disposed) return;
        await refresh();
        await takeOpen();
      } catch (error) {
        if (!disposed) setError(String(error));
      }
    })();
    const onFocus = () => {
      void refresh();
      void takeOpen();
    };
    const onVisible = () => {
      if (!document.hidden) onFocus();
    };
    // The backend owns firing. This refresh catches renamed/deleted sessions,
    // missed events, and a machine waking after its scheduled time. A window
    // that knows of no snooze has nothing to catch, so it asks nothing.
    const timer = window.setInterval(() => {
      if (remindersRef.current.length > 0) void refresh();
    }, 30_000);
    // Other windows store many things; only these two change what rings.
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === NOTIFICATIONS_KEY || event.key === SOUNDS_KEY) {
        configureCurrent();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(NOTIFICATIONS_CHANGE_EVENT, configureCurrent);
    window.addEventListener(SOUNDS_CHANGE_EVENT, configureCurrent);
    window.addEventListener("storage", onStorage);
    const unsubscribePreferences =
      subscribeNotificationPreferences(configureCurrent);
    return () => {
      disposed = true;
      unsubscribePreferences();
      revision.current++;
      configurationRevision.current++;
      subscriptions.forEach((unlisten) => unlisten());
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(NOTIFICATIONS_CHANGE_EVENT, configureCurrent);
      window.removeEventListener(SOUNDS_CHANGE_EVENT, configureCurrent);
      window.removeEventListener("storage", onStorage);
    };
  }, [configure, enabled, openHere, refresh]);

  const sessionIdsKey = JSON.stringify(openSessionIds);
  useEffect(() => {
    if (!enabled) return;
    void invoke("reminder_register_window", {
      sessionIds: JSON.parse(sessionIdsKey),
    }).catch((error) => setError(String(error)));
  }, [enabled, sessionIdsKey]);

  const open = useCallback(async (reminder: ReminderTarget) => {
    try {
      await invoke("reminder_open", {
        sessionId: reminder.sessionId,
        dueAt: reminder.dueAt,
      });
    } catch (error) {
      report(error);
    }
  }, []);

  useEffect(() => publishSnoozes(enabled ? reminders : []), [enabled, reminders]);
  useEffect(() => onEndSnooze((id, dueAt) => void cancel([id], dueAt)), [cancel]);
  useEffect(() => onRestoreSnooze((id, dueAt) => void schedule([id], dueAt)), [schedule]);

  return {
    reminders,
    due: reminders.filter((reminder) => {
      const project = knownNotificationProject(reminder.cwd);
      if (!project || reminder.dueAt > now) return false;
      const rule = getProjectNotificationRule(project.id, "reminders");
      return rule.enabled && reminder.dueAt > rule.after;
    }),
    error,
    refresh,
    schedule,
    cancel,
    dismissDue,
    open,
  };
}
