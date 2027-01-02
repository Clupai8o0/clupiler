import { formatReviewNotes, messageWithNotes, type ReviewNote } from "./reviewNotes";

// A slash command or a `!` shell line. A path like /Users/me has a second slash.
const COMMAND = /^\s*(?:\/[^\s/\\]+(?=\s|$)|!\S)/;

export function isCommandText(text: string): boolean {
  return COMMAND.test(text);
}

/** What goes to the agent, and which notes went with it. */
export function withNotes(
  text: string,
  notes: readonly ReviewNote[],
  held: boolean,
): { text: string; ids: string[] } {
  if (held || !notes.length || isCommandText(text)) {
    return { text, ids: [] };
  }
  return { text: messageWithNotes(text, notes), ids: notes.map((note) => note.id) };
}

/** The message box's text with the notes written out after it. */
export function textInBox(typed: string, notes: readonly ReviewNote[]): string {
  return [typed.trimEnd(), formatReviewNotes(notes)].filter(Boolean).join("\n\n");
}
