import {
  draftTextFits,
  saveReview,
  savedReview,
  subscribeDraftReview,
} from "../../sessions/data/chatStateStore";
import {
  addNote,
  editNote,
  removeNote,
  sanitizeReviewNotes,
  type ReviewNote,
  type ReviewNoteWhere,
} from "./reviewNotes";
import { NO_REVIEW, parseReview, serializeReview, type SavedReview } from "./savedReview";
import { sanitizeViewed, type ViewedFiles } from "./viewedFiles";

// The chat's saved row holds the tray as text. Reading it again for every
// render would hand out new lists each time, so the last read is kept per chat.
const cache = new Map<string, { raw: string; tray: SavedReview }>();
/** A deleted chat is never read again, so its entry would otherwise stay for good. */
const MAX_CACHED_TRAYS = 32;
/** Chats with a listener: each must get the same list back while nothing changes. */
const watched = new Map<string, number>();

function read(chatId: string): SavedReview {
  const raw = savedReview(chatId);
  if (!raw) {
    cache.delete(chatId);
    return NO_REVIEW;
  }
  const held = cache.get(chatId);
  if (held?.raw === raw) {
    return held.tray;
  }
  const tray = parseReview(raw);
  cache.delete(chatId);
  cache.set(chatId, { raw, tray });
  if (cache.size > MAX_CACHED_TRAYS) {
    for (const id of cache.keys()) {
      if (cache.size <= MAX_CACHED_TRAYS) {
        break;
      }
      if (id !== chatId && !watched.has(id)) {
        cache.delete(id);
      }
    }
  }
  return tray;
}

/** False when the tray would be too large to save: it is left as it was. */
function write(chatId: string, tray: SavedReview): boolean {
  const raw = serializeReview(tray);
  if (raw && !draftTextFits(raw)) {
    return false;
  }
  saveReview(chatId, raw);
  return true;
}

const emptied = new Set<(chatId: string) => void>();

/** Told when a chat's last note is deleted or sent from this window. A tray
 * that only reads empty for a moment, while its saved rows are read again, is
 * not that. */
export function onTrayEmptied(listener: (chatId: string) => void): () => void {
  emptied.add(listener);
  return () => {
    emptied.delete(listener);
  };
}

const added = new Set<(chatId: string, note: ReviewNote) => void>();

/** Told when this window adds a note, once it is in the tray. */
export function onNoteAdded(listener: (chatId: string, note: ReviewNote) => void): () => void {
  added.add(listener);
  return () => {
    added.delete(listener);
  };
}

/** The tray with some notes edited or taken out. */
function keep(chatId: string, tray: SavedReview, notes: readonly ReviewNote[]): boolean {
  if (notes === tray.notes) {
    return true;
  }
  if (!write(chatId, { ...tray, notes })) {
    return false;
  }
  if (!notes.length) {
    emptied.forEach((listener) => listener(chatId));
  }
  return true;
}

export function trayNotes(chatId: string): readonly ReviewNote[] {
  return read(chatId).notes;
}

export function addTrayNote(chatId: string, where: ReviewNoteWhere, body: string): ReviewNote | undefined {
  const tray = read(chatId);
  const notes = addNote(tray.notes, where, body, { id: crypto.randomUUID(), at: Date.now() });
  if (notes === tray.notes) {
    return undefined;
  }
  // Only a note that reads back the same after a restart is taken.
  const [made] = sanitizeReviewNotes([notes[notes.length - 1]]);
  if (!made || !write(chatId, { ...tray, notes: [...tray.notes, made] })) {
    return undefined;
  }
  added.forEach((listener) => listener(chatId, made));
  return made;
}

/** False when the longer note would make the tray too large to save: it is left as it was. */
export function editTrayNote(chatId: string, id: string, body: string): boolean {
  const tray = read(chatId);
  return keep(chatId, tray, editNote(tray.notes, id, body));
}

export function removeTrayNote(chatId: string, id: string): void {
  const tray = read(chatId);
  keep(chatId, tray, removeNote(tray.notes, id));
}

/** The message that carried these notes was taken. Notes added since stay. */
export function notesSent(chatId: string, ids: readonly string[]): void {
  const tray = read(chatId);
  const sent = new Set(ids);
  const notes = tray.notes.filter((note) => !sent.has(note.id));
  if (notes.length !== tray.notes.length) {
    keep(chatId, tray, notes);
  }
}

export function viewedFiles(chatId: string): ViewedFiles {
  return read(chatId).viewed;
}

/** False when the ticks would make the tray too large to save: they are left as they were. */
export function setViewedFiles(chatId: string, viewed: ViewedFiles): boolean {
  const tray = read(chatId);
  const next = sanitizeViewed(viewed);
  const entries = Object.entries(next);
  if (entries.length === Object.keys(tray.viewed).length &&
      entries.every(([path, marks]) => tray.viewed[path] === marks)) {
    return true;
  }
  return write(chatId, { ...tray, viewed: next });
}

export function subscribeReview(chatId: string, listener: () => void): () => void {
  watched.set(chatId, (watched.get(chatId) ?? 0) + 1);
  const stop = subscribeDraftReview(chatId, listener);
  let stopped = false;
  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    stop();
    const left = (watched.get(chatId) ?? 1) - 1;
    if (left > 0) {
      watched.set(chatId, left);
    } else {
      watched.delete(chatId);
    }
  };
}
