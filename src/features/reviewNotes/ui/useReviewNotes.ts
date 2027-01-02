import { useCallback, useSyncExternalStore } from "react";
import { subscribeReview, trayNotes } from "../model/noteTray";
import type { ReviewNote } from "../model/reviewNotes";

const NONE: readonly ReviewNote[] = [];

// Held notes are a choice for now only: a restart sends notes again.
const heldChats = new Set<string>();
const heldListeners = new Set<() => void>();

function subscribeHeld(listener: () => void): () => void {
  heldListeners.add(listener);
  return () => {
    heldListeners.delete(listener);
  };
}

export function notesHeld(chatId: string): boolean {
  return heldChats.has(chatId);
}

export function setNotesHeld(chatId: string, held: boolean): void {
  if (held) {
    heldChats.add(chatId);
  } else {
    heldChats.delete(chatId);
  }
  heldListeners.forEach((listener) => listener());
}

export function resetHeldNotes(): void {
  heldChats.clear();
}

/** The chat's tray, kept current. No chat means no notes. */
export function useReviewNotes(chatId: string | undefined) {
  const subscribe = useCallback(
    (listener: () => void) => (chatId ? subscribeReview(chatId, listener) : () => {}),
    [chatId],
  );
  const notes = useSyncExternalStore(subscribe, () => (chatId ? trayNotes(chatId) : NONE));
  const held = useSyncExternalStore(subscribeHeld, () => !!chatId && heldChats.has(chatId));
  return { notes, held };
}
