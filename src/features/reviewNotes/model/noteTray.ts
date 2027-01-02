import { hideKeys } from "../../../shared/lib/pastedKeys";
import {
  draftTextFits,
  saveReview,
  savedDraft,
  savedReview,
  subscribeDraftReview,
} from "../../sessions/data/chatStateStore";
import {
  addNote,
  editNote,
  MAX_NOTES,
  removeNote,
  sanitizeReviewNotes,
  type ReviewNote,
  type ReviewNoteWhere,
} from "./reviewNotes";
import { isViewed, sanitizeViewed, type ViewedFiles } from "./viewedFiles";

type Tray = { notes: readonly ReviewNote[]; viewed: ViewedFiles };
const empty: Tray = { notes: [], viewed: {} };
const cache = new Map<string, { raw: string; tray: Tray }>();

function parse(raw: string): Tray {
  try {
    const value = JSON.parse(raw);
    return { notes: sanitizeReviewNotes(value?.notes), viewed: sanitizeViewed(value?.viewed) };
  } catch {
    return empty;
  }
}

function read(chatId: string): Tray {
  // A refresh can replace the row even while the composer stays open.
  const raw = savedReview(chatId);
  if (!raw) {
    cache.delete(chatId);
    return empty;
  }
  const held = cache.get(chatId);
  if (held?.raw === raw) {
    return held.tray;
  }
  const tray = parse(raw);
  cache.set(chatId, { raw, tray });
  return tray;
}

function serialize({ notes, viewed }: Tray): string | undefined {
  const hasTicks = Object.keys(viewed).length > 0;
  if (!notes.length && !hasTicks) {
    return undefined;
  }
  return JSON.stringify({ notes: notes.length ? notes : undefined, viewed: hasTicks ? viewed : undefined });
}

// A viewer may have edited a copy of the owner's tray. Only its changes
// should follow it, or a note the owner sent would come back.
function combine(local: Tray, saved: Tray, base: Tray): Tray {
  const edits = new Map(local.notes.map((note) => [note.id, note]));
  const notes = new Map(saved.notes.map((note) => [note.id, note]));
  for (const note of base.notes) {
    const edit = edits.get(note.id);
    if (!edit && notes.get(note.id)?.body === note.body) {
      notes.delete(note.id);
    } else if (edit?.body === note.body) {
      edits.delete(note.id);
    }
  }
  for (const note of edits.values()) {
    notes.set(note.id, note);
  }
  const ticks = { ...saved.viewed };
  const changed = { ...local.viewed };
  for (const [path, mark] of Object.entries(base.viewed)) {
    if (isViewed(changed, path, mark)) {
      delete changed[path];
    } else if (isViewed(ticks, path, mark)) {
      delete ticks[path];
    }
  }
  return {
    notes: [...notes.values()].sort((left, right) => left.at - right.at),
    viewed: { ...ticks, ...changed },
  };
}

/** A null result leaves both rows in place. Trimming either would lose work. */
export function mergeReviews(first?: string, second?: string, base?: string): string | undefined | null {
  if (base && base === second) {
    return first;
  }
  if (!base && (!first || !second || first === second)) {
    return first || second;
  }
  const a = first ? parse(first) : empty;
  const b = second ? parse(second) : empty;
  const merged = combine(a, b, base ? parse(base) : empty);
  if (merged.notes.length > MAX_NOTES) {
    return null;
  }
  const review = serialize(merged);
  return review && !draftTextFits(review) ? null : review;
}

function write(chatId: string, tray: Tray): boolean {
  const review = serialize(tray);
  if (review && !draftTextFits(review)) {
    return false;
  }
  saveReview(chatId, review);
  return true;
}

export function trayNotes(chatId: string): readonly ReviewNote[] {
  return read(chatId).notes;
}

export function addTrayNote(chatId: string, where: ReviewNoteWhere, body: string): ReviewNote | undefined {
  // The database accepts or refuses the whole draft row.
  const draft = savedDraft(chatId);
  if (draft && (!draftTextFits(draft.text) || !draftTextFits(draft.stash ?? ""))) {
    return undefined;
  }
  const tray = read(chatId);
  if (where.kind !== "image" && where.quote) {
    where = { ...where, quote: hideKeys(where.quote).text };
  }
  if (where.kind === "plan") {
    where = { ...where, title: hideKeys(where.title).text };
  }
  const notes = addNote(tray.notes, where, hideKeys(body).text, { id: crypto.randomUUID(), at: Date.now() });
  if (notes === tray.notes) {
    return undefined;
  }
  // Only accept a note we can read back after a restart.
  const [made] = sanitizeReviewNotes([notes[notes.length - 1]]);
  if (!made || !write(chatId, { ...tray, notes: [...tray.notes, made] })) {
    return undefined;
  }
  return made;
}

export function editTrayNote(chatId: string, id: string, body: string): void {
  const tray = read(chatId);
  const notes = editNote(tray.notes, id, hideKeys(body).text);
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
  if (
    entries.length === Object.keys(tray.viewed).length &&
    entries.every(([path, mark]) => isViewed(tray.viewed, path, mark))
  ) {
    return;
  }
  write(chatId, { ...tray, viewed: next });
}

export function subscribeReview(chatId: string, listener: () => void): () => void {
  return subscribeDraftReview(chatId, listener);
}
