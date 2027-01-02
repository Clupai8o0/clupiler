import { hideKeys } from "../../../shared/lib/pastedKeys";
import { formatReviewNotes, type ReviewNote } from "./reviewNotes";

// A slash command or a `!` shell line. A path like /Users/me has a second slash.
const COMMAND = /^\s*(?:\/[^\s/\\]+(?=\s|$)|!\S)/;

export function isCommandText(text: string): boolean {
  return COMMAND.test(text);
}

/** The notes as they leave the tray. The message box checks what is typed for
 * keys and asks; a note never passes that check, so a key in one (a quoted
 * line of a diff, say) is always hidden. */
function notesText(notes: readonly ReviewNote[]): string {
  return hideKeys(formatReviewNotes(notes)).text;
}

/** What goes to the agent, and which notes went with it. A command takes no
 * notes, judged on `typed`: the text before a mode word such as /operator was
 * put in front of it. */
export function withNotes(
  text: string,
  notes: readonly ReviewNote[],
  held: boolean,
  typed = text,
): { text: string; ids: string[] } {
  if (held || !notes.length || isCommandText(typed)) {
    return { text, ids: [] };
  }
  return {
    text: [text.trim(), notesText(notes)].filter(Boolean).join("\n\n"),
    ids: notes.map((note) => note.id),
  };
}

/** The message box's text with the notes written out after it. */
export function textInBox(typed: string, notes: readonly ReviewNote[]): string {
  return [typed.trimEnd(), notesText(notes)].filter(Boolean).join("\n\n");
}
