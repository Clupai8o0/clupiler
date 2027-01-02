export const START_GATE_LIMIT = 3;
export const START_GATE_HOLD_MS = 1500;

// A waiting start can outlive a reload of the module that will catch it.
const cancelled = Symbol.for("monocode.StartCancelled");
export class StartCancelled extends Error {
  readonly [cancelled] = true;

  static [Symbol.hasInstance](error: unknown): boolean {
    return error instanceof Error && cancelled in error;
  }
}

/** A waiting start the app took back for a reason the person should read. */
export class StartRefused extends Error {}

export type StartGate = {
  run<T>(key: string, start: () => Promise<T>, options?: { exempt?: boolean }): Promise<T>;
  ready(key: string): void;
  prioritize(key: string): void;
  /** `why` fails the waiting start with that error instead of a quiet cancel. */
  cancel(key: string, why?: Error): boolean;
  waiting(): string[];
  active(): number;
};

type Waiting = { key: string; answered: boolean; begin(): void; cancel(why?: Error): void };
type Hold = { key: string; timer: ReturnType<typeof setTimeout> };

export type StartGateOptions = {
  /** Asked each time a place frees: a waiting start it picks goes first. */
  first?: (key: string) => boolean;
};

export function createStartGate(limit = START_GATE_LIMIT, options: StartGateOptions = {}): StartGate {
  let queue: Waiting[] = [];
  // Starts that have a place and have not finished yet, oldest first.
  const starting: Waiting[] = [];
  let draining = false;
  let active = 0;
  const held = new Set<Hold>();

  function drain() {
    // Several starts can throw in a row. Avoid recursing for each one.
    if (draining) {
      return;
    }
    draining = true;
    while (active < limit && queue.length > 0) {
      active += 1;
      const first = options.first;
      const at = first ? queue.findIndex((item) => first(item.key)) : -1;
      const next = queue.splice(Math.max(at, 0), 1)[0];
      starting.push(next);
      next.begin();
    }
    draining = false;
  }

  function releaseOldest(key: string): boolean {
    for (const hold of held) {
      if (hold.key === key) {
        release(hold);
        return true;
      }
    }
    return false;
  }

  function release(hold?: Hold) {
    if (hold) {
      held.delete(hold);
      clearTimeout(hold.timer);
    }
    active -= 1;
    drain();
  }

  return {
    run(key, start, options) {
      return new Promise((resolve, reject) => {
        if (options?.exempt) {
          resolve(start());
          return;
        }

        async function begin() {
          try {
            const value = await start();
            starting.splice(starting.indexOf(item), 1);
            if (item.answered) {
              release();
            } else {
              // The process has a pid but may still be loading.
              const hold: Hold = {
                key,
                timer: setTimeout(() => release(hold), START_GATE_HOLD_MS),
              };
              held.add(hold);
            }
            resolve(value);
          } catch (error) {
            const at = starting.indexOf(item);
            if (at >= 0) {
              starting.splice(at, 1);
            }
            release();
            reject(error);
          }
        }

        const item = { key, answered: false, begin, cancel: (why?: Error) => reject(why ?? new StartCancelled()) };
        queue.push(item);
        drain();
      });
    },
    ready(key) {
      if (releaseOldest(key)) {
        return;
      }
      // Ready before its start is over: the place goes when the start does.
      const early = starting.find((item) => item.key === key && !item.answered);
      if (early) {
        early.answered = true;
      }
    },
    prioritize(key) {
      queue.sort((a, b) => Number(b.key === key) - Number(a.key === key));
    },
    cancel(key, why) {
      const before = queue.length;
      queue = queue.filter((item) => {
        if (item.key !== key) {
          return true;
        }
        item.cancel(why);
        return false;
      });
      return before !== queue.length;
    },
    waiting: () => queue.map((item) => item.key),
    active: () => active,
  };
}
