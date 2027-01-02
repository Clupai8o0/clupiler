import { invoke } from "@tauri-apps/api/core";
import { remoteSessionFor } from "../../connections/model/connections";

/** Which chats are muted. The session store holds the truth; this copy answers
 * the alert paths at once and is shared by every window, because the window that
 * rings is often not the one where the chat was muted. */
const KEY = "monocode.mutedChats";

/** When each chat's flag last changed, in any window. A list read that began
 * before a change can arrive after it, and must not undo it. */
const CHANGED_KEY = `${KEY}.changed`;
const FRESH_MS = 5_000;

let loaded = false;
/** False once a write to storage failed: memory then holds more than storage. */
let stored = true;
let watching = false;
let ids = new Set<string>();
let changedAt: Record<string, number> = {};
const pending = new Map<string, number>();
/** The last change time this window wrote for each chat. */
const mine = new Map<string, number>();
const listeners = new Set<() => void>();

/** One listener for the whole window, however many rows ask. */
function watch(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== KEY && event.key !== CHANGED_KEY) return;
    loaded = false;
    for (const listener of [...listeners]) listener();
  });
}

/** Storage is read once, then again only after another window changes it. */
function read(): Set<string> {
  if (loaded) return ids;
  watch();
  loaded = true;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    ids = new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
    const times: unknown = JSON.parse(localStorage.getItem(CHANGED_KEY) ?? "{}");
    changedAt = times && typeof times === "object" ? (times as Record<string, number>) : {};
  } catch {
    /* without storage the copy in memory still answers */
  }
  return ids;
}

const fresh = (id: string, now: number) => now - (changedAt[id] ?? 0) < FRESH_MS;

/** `now` marks the change as the person's own, made at that time. */
function apply(changes: readonly (readonly [string, boolean])[], now?: number): void {
  // The person's own change starts from what every window saved, not from
  // this window's copy: another window's change may not have been heard yet.
  if (now !== undefined && stored) loaded = false;
  const next = new Set(read());
  let changed = false;
  for (const [id, muted] of changes) {
    if (next.has(id) === muted) continue;
    changed = true;
    if (muted) next.add(id);
    else next.delete(id);
  }
  if (now !== undefined) {
    for (const [id] of changes) mine.set(id, now);
    changedAt = Object.fromEntries([
      ...Object.entries(changedAt).filter(([id]) => fresh(id, now)),
      ...changes.map(([id]) => [id, now] as const),
    ]);
  }
  if (!changed && now === undefined) return;
  ids = next;
  try {
    if (now !== undefined) localStorage.setItem(CHANGED_KEY, JSON.stringify(changedAt));
    if (changed) localStorage.setItem(KEY, JSON.stringify([...next]));
  } catch {
    stored = false; // kept in memory for this run
  }
  if (changed) {
    for (const listener of [...listeners]) listener();
  }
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
  watch();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Marks the chat as just changed, without touching its flag. */
function touch(sessionId: string): void {
  const now = Date.now();
  mine.set(sessionId, now);
  changedAt = {
    ...Object.fromEntries(Object.entries(changedAt).filter(([id]) => fresh(id, now))),
    [sessionId]: now,
  };
  try {
    localStorage.setItem(CHANGED_KEY, JSON.stringify(changedAt));
  } catch {
    /* kept in memory for this run */
  }
}

/** Take the flag from freshly read session rows. */
export function feedMuted(rows: readonly { id: string; muted?: boolean }[]): void {
  read();
  const now = Date.now();
  apply(
    rows
      .filter((row) => !pending.has(row.id) && !fresh(row.id, now))
      .map((row) => [row.id, !!row.muted] as const),
  );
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
  apply([[sessionId, muted]], Date.now());
  try {
    await write(sessionId, muted);
    // Counted from the save: a list read that began before it may still be on its way.
    touch(sessionId);
  } catch (error) {
    // Put it back only while this window made the last change to the chat:
    // another window may have set the same flag since, and saved it.
    if (stored) loaded = false;
    read();
    const last = changedAt[sessionId];
    if (pending.get(sessionId) === 1 && (last === undefined || last === mine.get(sessionId))) {
      apply([[sessionId, before]], Date.now());
    }
    throw error;
  } finally {
    const left = (pending.get(sessionId) ?? 1) - 1;
    if (left > 0) pending.set(sessionId, left);
    else pending.delete(sessionId);
  }
}

/** Test helper: forget what is held in memory. */
export function resetMute(): void {
  loaded = false;
  stored = true;
  ids = new Set();
  changedAt = {};
  mine.clear();
  pending.clear();
  listeners.clear();
}
