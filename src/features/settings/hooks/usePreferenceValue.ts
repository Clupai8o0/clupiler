import { useCallback, useSyncExternalStore } from "react";
import { subscribePreferenceWrites } from "../model/storageFlags";

/** A saved preference that updates as soon as Settings, in any window, changes it. */
export function usePreferenceValue<T extends string | number | boolean>(
  key: string,
  load: () => T,
): T {
  const subscribe = useCallback(
    (notify: () => void) => {
      const stop = subscribePreferenceWrites((written) => {
        if (written === key) notify();
      });
      const onStorage = (event: StorageEvent) => {
        if (event.key === key || event.key === null) notify();
      };
      window.addEventListener("storage", onStorage);
      return () => {
        stop();
        window.removeEventListener("storage", onStorage);
      };
    },
    [key],
  );
  return useSyncExternalStore(subscribe, load, load);
}
