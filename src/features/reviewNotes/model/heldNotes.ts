import { onTrayEmptied, trayNotes } from "./noteTray";

// Held notes are a choice for now only: a restart sends notes again.
const held = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeHeld(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notesHeld(chatId: string): boolean {
  return held.has(chatId);
}

export function setNotesHeld(chatId: string, hold: boolean): void {
  if (hold === held.has(chatId)) {
    return;
  }
  if (hold) {
    if (!trayNotes(chatId).length) {
      return;
    }
    held.add(chatId);
  } else {
    held.delete(chatId);
  }
  listeners.forEach((listener) => listener());
}

// The hold is on the notes in the tray. Once the last of them is sent or
// deleted it ends, so a later note goes with its message. It stays while the
// tray is only read again, as when the chat comes back from another window.
onTrayEmptied((chatId) => setNotesHeld(chatId, false));

export function resetHeldNotes(): void {
  held.clear();
}
