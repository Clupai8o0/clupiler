// A chat's review notes and viewed ticks are saved beside its typed text as
// one string of JSON: { notes?: [{ id, at, ... }], viewed?: { path: mark } }.
// The store only ever joins two of them. It reads no more of a note than its
// id and time, so the notes feature (and its parser) is not loaded at startup.

/** The notes tray's own limit (`MAX_NOTES`); a test keeps the two the same. */
export const MAX_SAVED_NOTES = 200;

/** How many ticks one path keeps (`MAX_MARKS`); a test keeps the two the same. */
export const MAX_SAVED_MARKS = 4;

type Note = { id: string; at: number };
type Review = { notes: Note[]; viewed: Record<string, unknown> };

function read(raw: string): Review {
  try {
    const value = JSON.parse(raw);
    const notes = Array.isArray(value?.notes) ? value.notes : [];
    const viewed = value?.viewed;
    return {
      notes: notes.filter(
        (note: unknown): note is Note =>
          typeof note === "object" && note !== null &&
          typeof (note as Note).id === "string" && Number.isFinite((note as Note).at),
      ),
      viewed: viewed && typeof viewed === "object" && !Array.isArray(viewed) ? viewed : {},
    };
  } catch {
    return { notes: [], viewed: {} };
  }
}

function write({ notes, viewed }: Review): string | undefined {
  const ticked = Object.keys(viewed).length > 0;
  if (!notes.length && !ticked) {
    return undefined;
  }
  return JSON.stringify({ notes: notes.length ? notes : undefined, viewed: ticked ? viewed : undefined });
}

/**
 * Two windows each kept notes for one chat, or one chat's notes move to
 * another. Every note stays, one per id, and where both have a note `mine`
 * wins. A file's ticks from both stay, mine last. Past the limits the oldest
 * notes go: the newest are the ones still being written.
 */
export function mergeReviews(
  mine: string | undefined,
  theirs: string | undefined,
  fits: (text: string) => boolean,
): string | undefined {
  if (!mine || !theirs || mine === theirs) {
    return mine || theirs;
  }
  const a = read(mine);
  const b = read(theirs);
  const byId = new Map<string, Note>();
  for (const note of [...b.notes, ...a.notes]) {
    byId.set(note.id, note);
  }
  let notes = [...byId.values()].sort((left, right) => left.at - right.at).slice(-MAX_SAVED_NOTES);
  const viewed = { ...b.viewed, ...a.viewed };
  // One path can be ticked in more than one diff: both sides' ticks stay, mine last.
  for (const [path, mark] of Object.entries(a.viewed)) {
    const other = b.viewed[path];
    if (typeof mark === "string" && typeof other === "string" && mark !== other) {
      const marks = `${other} ${mark}`.split(" ").filter(Boolean);
      const mineLast = marks.filter((one, index) => marks.lastIndexOf(one) === index);
      viewed[path] = mineLast.slice(-MAX_SAVED_MARKS).join(" ");
    }
  }
  let text = write({ notes, viewed });
  while (text && !fits(text) && notes.length) {
    notes = notes.slice(1);
    text = write({ notes, viewed });
  }
  return text && fits(text) ? text : mine;
}
