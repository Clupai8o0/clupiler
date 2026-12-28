import { useEffect, useState } from "react";
import { windowLocks } from "../../phones/model/codeTurns";
import { isWindowFocused, subscribeWindowFocused } from "../model/notifications";

const ALERTS = "monocode:shared-alerts";

/**
 * Whether this window alerts for what every window sees, such as a chat this
 * computer's engine runs. Of all windows one does, or each would send its own
 * banner and add to the Dock count: the one the user looked at last, which
 * knows whether the chat is on screen. Undefined until that is settled.
 */
export function useAlertWindow(): boolean | undefined {
  const [alerts, setAlerts] = useState<boolean | undefined>(() => (windowLocks() ? undefined : true));
  useEffect(() => {
    const locks = windowLocks();
    if (!locks) return;
    const left = new AbortController();
    let holding = false;
    let waiting = false;
    let release = () => {};
    const hold = async (lock: Lock | null) => {
      if (!lock || left.signal.aborted) return;
      holding = true;
      setAlerts(true);
      await new Promise<void>((resolve) => { release = resolve; });
    };
    // Rejects when another window takes the lock over.
    const lost = () => {
      release();
      if (left.signal.aborted) return;
      holding = false;
      setAlerts(false);
      wait();
    };
    // In line for when the window that alerts closes.
    const wait = () => {
      if (waiting) return;
      waiting = true;
      locks.request(ALERTS, { signal: left.signal }, (lock) => {
        waiting = false;
        return hold(lock);
      }).catch(lost);
    };
    const take = () => {
      if (isWindowFocused() && !holding) locks.request(ALERTS, { steal: true }, hold).catch(lost);
    };
    if (isWindowFocused()) take();
    else locks.request(ALERTS, { ifAvailable: true }, (lock) => {
      if (lock) return hold(lock);
      setAlerts((current) => current ?? false);
      wait();
    }).catch(lost);
    const unsubscribe = subscribeWindowFocused(take);
    return () => {
      unsubscribe();
      left.abort();
      release();
    };
  }, []);
  return alerts;
}
