import { useCallback, useSyncExternalStore } from "react";
import { notesHeld, subscribeHeld } from "../model/heldNotes";
import { subscribeReview, trayNotes } from "../model/noteTray";
import type { ReviewNote } from "../model/reviewNotes";

const NONE: readonly ReviewNote[] = [];

/** The chat's tray, kept current. No chat means no notes. */
export function useReviewNotes(chatId: string | undefined) {
  const subscribe = useCallback(
    (listener: () => void) => (chatId ? subscribeReview(chatId, listener) : () => {}),
    [chatId],
  );
  const notes = useSyncExternalStore(subscribe, () => (chatId ? trayNotes(chatId) : NONE));
  const held = useSyncExternalStore(subscribeHeld, () => !!chatId && notesHeld(chatId));
  return { notes, held };
}
