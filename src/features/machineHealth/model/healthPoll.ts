export const HEALTH_POLL_MS = 3_000;
export const HEALTH_POLL_LOW_POWER_MS = 12_000;

type PollDeps<T> = {
  read: () => Promise<T>;
  lowPower: () => boolean;
  onRows: (rows: T) => void;
  onError?: () => void;
};

export function startHealthPoll<T>({ read, lowPower, onRows, onError }: PollDeps<T>) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll() {
    try {
      const rows = await read();
      if (!stopped) {
        onRows(rows);
      }
    } catch {
      if (!stopped) {
        onError?.();
      }
    }
    // Time from completion so a slow Mac never queues another read.
    if (!stopped) {
      timer = setTimeout(poll, lowPower() ? HEALTH_POLL_LOW_POWER_MS : HEALTH_POLL_MS);
    }
  }

  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
