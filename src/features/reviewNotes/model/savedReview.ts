import { sanitizeReviewNotes, type ReviewNote } from "./reviewNotes";
import { sanitizeViewed, type ViewedFiles } from "./viewedFiles";

/** What a chat keeps for review: its notes, oldest first, and its viewed ticks. */
export type SavedReview = { notes: readonly ReviewNote[]; viewed: ViewedFiles };

export const NO_REVIEW: SavedReview = { notes: [], viewed: {} };

/** Saved text that cannot be read is an empty tray, never an error. */
export function parseReview(raw: string | undefined): SavedReview {
  if (!raw) {
    return NO_REVIEW;
  }
  try {
    const value = JSON.parse(raw);
    return { notes: sanitizeReviewNotes(value?.notes), viewed: sanitizeViewed(value?.viewed) };
  } catch {
    return NO_REVIEW;
  }
}

/** Nothing to keep is no text at all, so the chat's saved row can go. */
export function serializeReview({ notes, viewed }: SavedReview): string | undefined {
  const ticked = Object.keys(viewed).length > 0;
  if (!notes.length && !ticked) {
    return undefined;
  }
  return JSON.stringify({ notes: notes.length ? notes : undefined, viewed: ticked ? viewed : undefined });
}
