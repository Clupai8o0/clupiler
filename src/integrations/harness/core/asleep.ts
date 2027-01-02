// Only the window running the agent knows when it stopped.
let asleep = new Set<string>();
const listeners = new Set<() => void>();

export function asleepSessions(): ReadonlySet<string> {
  return asleep;
}

export function isAsleep(id: string): boolean {
  return asleep.has(id);
}

function publish(next: Set<string>): void {
  asleep = next;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function markAsleep(id: string): void {
  if (!asleep.has(id)) {
    publish(new Set(asleep).add(id));
  }
}

export function markAwake(id: string): void {
  if (asleep.has(id)) {
    const next = new Set(asleep);
    next.delete(id);
    publish(next);
  }
}

export function subscribeAsleep(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAsleep(): void {
  if (asleep.size) {
    publish(new Set());
  }
}
