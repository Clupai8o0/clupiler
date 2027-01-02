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
import { isViewed, sanitizeViewed, type ViewedFiles } from "./viewedFiles";

// The chat's saved row holds the tray as text. Reading it again for every
// render would hand out new lists each time, so the last read is kept per chat.
const cache = new Map<string, { raw: string; tray: SavedReview }>();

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
  cache.set(chatId, { raw, tray });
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
  return made;
}

export function editTrayNote(chatId: string, id: string, body: string): void {
  const tray = read(chatId);
  const notes = editNote(tray.notes, id, body);
  if (notes !== tray.notes) {
    write(chatId, { ...tray, notes });
  }
}

export function removeTrayNote(chatId: string, id: string): void {
  const tray = read(chatId);
  const notes = removeNote(tray.notes, id);
  if (notes !== tray.notes) {
    write(chatId, { ...tray, notes });
  }
}

/** The message that carried these notes was taken. Notes added since stay. */
export function notesSent(chatId: string, ids: readonly string[]): void {
  const tray = read(chatId);
  const sent = new Set(ids);
  const notes = tray.notes.filter((note) => !sent.has(note.id));
  if (notes.length !== tray.notes.length) {
    write(chatId, { ...tray, notes });
  }
}

export function viewedFiles(chatId: string): ViewedFiles {
  return read(chatId).viewed;
}

export function setViewedFiles(chatId: string, viewed: ViewedFiles): void {
  const tray = read(chatId);
  const next = sanitizeViewed(viewed);
  const entries = Object.entries(next);
  if (entries.length === Object.keys(tray.viewed).length &&
      entries.every(([path, mark]) => isViewed(tray.viewed, path, mark))) {
    return;
  }
  write(chatId, { ...tray, viewed: next });
}

export function subscribeReview(chatId: string, listener: () => void): () => void {
  return subscribeDraftReview(chatId, listener);
}
