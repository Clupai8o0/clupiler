import type { SessionRuntime } from "../../sessions/runtime/runtimeTypes";
import { breakerCap, emptyBreaker, sampleBreaker, wakeBreaker, type BreakerSetting } from "./breaker";
import { memoryByChat, type HealthProcess } from "./healthRows";
import type { sleepChat } from "./sleepChat";

export const BREAKER_EVERY_MS = 10_000;
export const BREAKER_EVERY_LOW_POWER_MS = 30_000;

// A send can arrive while Sleep is still waiting for the agent to exit.
const pending = new Map<string, Promise<void>>();

export function pendingBreakerTrip(chatId: string) {
  return pending.get(chatId);
}

// The runtime keeps the message and its files until Sleep publishes the note.
export function holdForBreaker(runtime?: SessionRuntime, stopping?: Promise<void>) {
  if (!runtime || !stopping) {
    return;
  }
  // Only a handoff hold covers both Resume and Send now.
  const hold = { owner: "handoff", key: "memory-stop" } as const;
  if (runtime.snapshot().holds.some((item) => item.owner === hold.owner && item.key === hold.key)) {
    return;
  }
  runtime.dispatch({ type: "queue.hold", ...hold });
  const release = () => runtime.dispatch({ type: "queue.release", ...hold });
  void stopping.then(release, release);
}

export type BreakerTrip = {
  chatId: string;
  title: string;
  memoryBytes: number;
  capBytes: number;
};

export type BreakerDeps = {
  hasAgents(): boolean;
  chats(processes: HealthProcess[]): { id: string; title: string }[];
  lowPower(): boolean;
  setting(): BreakerSetting;
  readProcesses(): Promise<HealthProcess[]>;
  totalMemoryBytes(): Promise<number | null>;
  capOverrideBytes?(): number | undefined | null;
  stopAndSleep(id: string): ReturnType<typeof sleepChat>;
  onStopping?(id: string, stopping: Promise<void>): void;
  tell(trip: BreakerTrip): void;
};

export function startBreaker(deps: BreakerDeps) {
  let state = emptyBreaker();
  let previousCap: number | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;

  async function trip(details: BreakerTrip) {
    let asleep = false;
    try {
      asleep = await deps.stopAndSleep(details.chatId) === "asleep";
    } catch {
      // A refused stop must not silence this chat for good.
    }
    if (!asleep) {
      state = wakeBreaker(state, details.chatId);
    } else if (!stopped) {
      deps.tell(details);
    }
  }

  async function tick() {
    try {
      if (deps.setting() === "off" || !deps.hasAgents()) {
        previousCap = null;
        return;
      }
      const override = deps.capOverrideBytes?.();
      const [processes, total] = await Promise.all([
        deps.readProcesses(),
        override == null ? deps.totalMemoryBytes() : null,
      ]);
      const setting = deps.setting();
      const capBytes = override ?? breakerCap(total ?? 0, setting);
      if (stopped || setting === "off" || capBytes === null) {
        previousCap = null;
        return;
      }
      if (capBytes !== previousCap) {
        // Keep sleeping chats latched, but start counting at the new limit.
        state = sampleBreaker(state, {}, capBytes).state;
        previousCap = capBytes;
      }
      const titles = new Map(deps.chats(processes).map(({ id, title }) => [id, title]));
      const memory = memoryByChat(processes, [...titles.keys()]);
      const next = sampleBreaker(state, memory, capBytes);
      state = next.state;
      for (const item of next.trip) {
        // One slow stop must not block the other chats.
        const done = trip({ ...item, title: titles.get(item.chatId)!, capBytes });
        pending.set(item.chatId, done);
        const clear = () => {
          if (pending.get(item.chatId) === done) {
            pending.delete(item.chatId);
          }
        };
        void done.then(clear, clear);
        deps.onStopping?.(item.chatId, done);
      }
    } catch {
      // A failed read says nothing about how much memory a chat uses.
    } finally {
      if (!stopped) {
        schedule();
      }
    }
  }

  function schedule() {
    timer = setTimeout(tick, deps.lowPower() ? BREAKER_EVERY_LOW_POWER_MS : BREAKER_EVERY_MS);
  }

  schedule();
  return {
    woke(chatId: string) {
      // A manual sleep between ticks also ends a partial count.
      delete state[chatId];
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
