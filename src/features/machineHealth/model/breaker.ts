export const BREAKER_SAMPLES = 3;

export type BreakerSetting = "quarter" | "half" | "three-quarters" | "off";
export type BreakerState = { [chatId: string]: { over: number; tripped: boolean } };

export function emptyBreaker(): BreakerState {
  return Object.create(null);
}

export function breakerCap(totalMemoryBytes: number, setting: BreakerSetting): number | null {
  if (setting === "off" || !Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) {
    return null;
  }
  const shares = { quarter: 0.25, half: 0.5, "three-quarters": 0.75 };
  return totalMemoryBytes * shares[setting];
}

export function sampleBreaker(
  previous: BreakerState,
  memoryByChat: Record<string, number>,
  capBytes: number | null,
): { state: BreakerState; trip: { chatId: string; memoryBytes: number }[] } {
  const state = emptyBreaker();
  const trip: { chatId: string; memoryBytes: number }[] = [];
  if (capBytes === null) {
    return { state, trip };
  }

  // A stopped chat disappears from samples. Only waking it clears its trip.
  for (const [chatId, entry] of Object.entries(previous)) {
    if (entry.tripped) {
      state[chatId] = entry;
    }
  }
  for (const [chatId, memoryBytes] of Object.entries(memoryByChat)) {
    if (memoryBytes > capBytes && !state[chatId]) {
      const over = (previous[chatId]?.over ?? 0) + 1;
      const tripped = over >= BREAKER_SAMPLES;
      state[chatId] = { over, tripped };
      if (tripped) {
        trip.push({ chatId, memoryBytes });
      }
    }
  }
  return { state, trip };
}

export function wakeBreaker(state: BreakerState, chatId: string): BreakerState {
  if (!state[chatId]?.tripped) {
    return state;
  }
  const next = Object.assign(emptyBreaker(), state);
  delete next[chatId];
  return next;
}
