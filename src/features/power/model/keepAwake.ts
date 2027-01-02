export type KeepAwakeMode = "always" | "notSaving" | "never";
export const KEEP_AWAKE_DEFAULT: KeepAwakeMode = "notSaving";
const KEY = "monocode.keepAwake.v1";
const listeners = new Set<() => void>();

export function wantsAwake(working: number, mode: KeepAwakeMode, saving: boolean): boolean {
  return working > 0 && (mode === "always" || (mode === "notSaving" && !saving));
}

export function keepAwakeMode(): KeepAwakeMode {
  try {
    const mode = localStorage.getItem(KEY);
    return mode === "always" || mode === "never" ? mode : KEEP_AWAKE_DEFAULT;
  } catch {
    return KEEP_AWAKE_DEFAULT;
  }
}

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

export function setKeepAwakeMode(mode: KeepAwakeMode): boolean {
  const previous = keepAwakeMode();
  try {
    localStorage.setItem(KEY, mode);
  } catch (error) {
    console.warn("[power] could not save keep-awake setting", error);
    return false;
  }
  if (mode !== previous) {
    notify();
  }
  return true;
}

function onStorage(event: StorageEvent) {
  if (event.key === KEY || event.key === null) {
    notify();
  }
}

export function subscribeKeepAwake(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}
