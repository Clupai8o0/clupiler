import type { ExplorerMenuItem } from "../../files/ui/ExplorerMenu";

export const folderMenuItems: ExplorerMenuItem[] = [
  { kind: "item", id: "rename", label: "Rename", shortcut: "F2" },
  { kind: "sep" },
  { kind: "item", id: "ungroup", label: "Ungroup" },
];
