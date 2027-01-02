import { invoke } from "@tauri-apps/api/core";
import { remoteSessionFor } from "../../connections/model/connections";

/** Which chats are muted. The session store holds the truth; this copy answers
 * the alert paths at once and is shared by every window, because the window that
 * rings is often not the one where the chat was muted. */
const KEY = "monocode.mutedChats";

let raw: string | null = null;
let ids = new Set<string>();
const pending = new Map<string, number>();
const listeners = new Set<() => void>();

function read(): Set<string> {
  try {
    const next = localStorage.getItem(KEY);
    if (next !== raw) {
      raw = next;
      const saved: unknown = JSON.parse(next ?? "[]");
      ids = new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
    }
  } catch {
    /* without storage the copy in memory still answers */
  }
  return ids;
}

function apply(changes: readonly (readonly [string, boolean])[]): void {
  const next = new Set(read());
  let changed = false;
  for (const [id, muted] of changes) {
    if (next.has(id) === muted) continue;
    changed = true;
    if (muted) next.add(id);
    else next.delete(id);
  }
  if (!changed) return;
  ids = next;
  try {
    const value = JSON.stringify([...next]);
    localStorage.setItem(KEY, value);
    raw = value;
  } catch {
    /* kept in memory for this run */
  }
  for (const listener of [...listeners]) listener();
}

/** A tab on another machine's chat has its own id, so ask about that chat too. */
export function isMuted(sessionId: string): boolean {
  const muted = read();
  if (muted.size === 0) return false;
  if (muted.has(sessionId)) return true;
  const shown = remoteSessionFor(sessionId);
  return shown !== undefined && muted.has(shown);
}

export function subscribeMuted(listener: () => void): () => void {
  const stored = (event: StorageEvent) => {
    if (event.key === KEY) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", stored);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", stored);
  };
}

/** Take the flag from freshly read session rows. */
export function feedMuted(rows: readonly { id: string; muted?: boolean }[]): void {
  apply(rows.filter((row) => !pending.has(row.id)).map((row) => [row.id, !!row.muted] as const));
}

const saveLocal = (sessionId: string, muted: boolean) =>
  invoke("session_set_muted", { sessionId, muted });

export async function setMuted(
  sessionId: string,
  muted: boolean,
  write: (sessionId: string, muted: boolean) => unknown = saveLocal,
): Promise<void> {
  const before = read().has(sessionId);
  pending.set(sessionId, (pending.get(sessionId) ?? 0) + 1);
  apply([[sessionId, muted]]);
  try {
    await write(sessionId, muted);
  } catch (error) {
    if (pending.get(sessionId) === 1) apply([[sessionId, before]]);
    throw error;
  } finally {
    const left = (pending.get(sessionId) ?? 1) - 1;
    if (left > 0) pending.set(sessionId, left);
    else pending.delete(sessionId);
  }
}

/** Test helper: forget what is held in memory. */
export function resetMute(): void {
  raw = null;
  ids = new Set();
  pending.clear();
  listeners.clear();
}
