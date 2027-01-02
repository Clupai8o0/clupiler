import { onNoteAdded, onTrayEmptied, trayNotes } from "./noteTray";

// Held notes are a choice for now only: a restart sends notes again.
// The hold is on the notes that were in the tray when it was made, by id.
const held = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

export function subscribeHeld(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True while at least one of the held notes is still in the tray. Notes that
 * went from another window leave a hold on nothing, which holds no later note. */
export function notesHeld(chatId: string): boolean {
  const ids = held.get(chatId);
  return !!ids && trayNotes(chatId).some((note) => ids.has(note.id));
}

export function setNotesHeld(chatId: string, hold: boolean): void {
  const was = notesHeld(chatId);
  if (hold) {
    const notes = trayNotes(chatId);
    if (!notes.length) {
      return;
    }
    held.set(chatId, new Set(notes.map((note) => note.id)));
  } else if (!held.delete(chatId)) {
    return;
  }
  if (was !== hold) {
    listeners.forEach((listener) => listener());
  }
}

// Once the last note is sent or deleted here the hold ends, so a later note
// goes with its message. It stays while the tray is only read again, as when
// the chat comes back from another window with the same notes.
onTrayEmptied((chatId) => setNotesHeld(chatId, false));

// A note added beside held ones is held with them. Added to a tray whose held
// notes are gone, it ends what is left of the hold.
onNoteAdded((chatId, note) => {
  if (notesHeld(chatId)) {
    held.get(chatId)?.add(note.id);
  } else {
    held.delete(chatId);
  }
});

export function resetHeldNotes(): void {
  held.clear();
}
