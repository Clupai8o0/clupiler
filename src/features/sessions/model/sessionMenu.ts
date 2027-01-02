import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";
import { formatReminderTime } from "./sessionReminders";

export const folderMenuItems: ExplorerMenuItem[] = [
  { kind: "item", id: "rename", label: "Rename", shortcut: "F2" },
  { kind: "sep" },
  { kind: "item", id: "ungroup", label: "Ungroup" },
];

/** The menu's first entry while a picked chat has a reminder waiting. */
export function cancelReminderItems(times: readonly number[]): ExplorerMenuItem[] {
  if (times.length === 0) return [];
  return [
    {
      kind: "item",
      id: "reminder:cancel",
      label: "Cancel reminder",
      description: times.length === 1 ? formatReminderTime(times[0]) : "Multiple reminder times",
    },
    { kind: "sep" },
  ];
}
