import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setOpen(next: boolean) {
  if (open !== next) {
    open = next;
    for (const listener of listeners) {
      listener();
    }
  }
}

export function openHealthPanel() {
  setOpen(true);
}

export function closeHealthPanel() {
  setOpen(false);
}

export function toggleHealthPanel() {
  setOpen(!open);
}

export function useHealthPanelOpen() {
  return useSyncExternalStore(subscribe, () => open, () => false);
}
