import { subscribeReview, trayNotes } from "./noteTray";

// Held notes are a choice for now only: a restart sends notes again.
// Each held chat keeps the way to stop watching its tray.
const held = new Map<string, () => void>();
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
    // The hold is on the notes in the tray. Once they are gone (sent, deleted,
    // or the chat removed) it ends, so a later note goes with its message.
    held.set(
      chatId,
      subscribeReview(chatId, () => {
        if (!trayNotes(chatId).length) {
          setNotesHeld(chatId, false);
        }
      }),
    );
  } else {
    held.get(chatId)?.();
    held.delete(chatId);
  }
  listeners.forEach((listener) => listener());
}

export function resetHeldNotes(): void {
  for (const stop of held.values()) {
    stop();
  }
  held.clear();
}
