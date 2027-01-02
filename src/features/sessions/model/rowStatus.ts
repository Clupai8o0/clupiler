/** The one line each working chat's row shows about what its agent is doing. */
let statuses: ReadonlyMap<string, string> = new Map();
const listeners = new Map<string, Set<() => void>>();

export function rowStatus(id: string): string | undefined {
  return statuses.get(id);
}

export function subscribeRowStatus(id: string, listener: () => void): () => void {
  const own = listeners.get(id) ?? new Set();
  own.add(listener);
  listeners.set(id, own);
  return () => {
    own.delete(listener);
    if (!own.size && listeners.get(id) === own) {
      listeners.delete(id);
    }
  };
}

/** Replaces every line, telling only the rows whose text changed. */
export function setRowStatuses(next: ReadonlyMap<string, string>): void {
  const previous = statuses;
  statuses = next;
  for (const [id, own] of listeners) {
    if (previous.get(id) !== next.get(id)) {
      for (const listener of [...own]) {
        listener();
      }
    }
  }
}
