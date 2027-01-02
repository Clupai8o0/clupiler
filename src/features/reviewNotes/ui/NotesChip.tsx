import { useEffect, useRef, useState } from "react";
import { Undo2, X } from "../../../shared/ui/icons";
import { NotesTray } from "./NotesTray";
import type { ReviewNote } from "../model/reviewNotes";
import { setNotesHeld } from "../model/heldNotes";
import { useReviewNotes } from "./useReviewNotes";

type Props = {
  chatId: string;
  /** The notes would go with the message now in the box, unless held. */
  willGo: boolean;
  /** False while the chat is off screen, so no tray floats over another one. */
  shown: boolean;
  canSend: boolean;
  /** False when the message was not taken. */
  onSend: (notes: readonly ReviewNote[]) => boolean;
  /** False when the text would be too long for the box. */
  onPutInBox: (notes: readonly ReviewNote[]) => boolean;
  /** The tray was emptied by hand, so the chip that had focus is gone. */
  onDone: () => void;
};

export function NotesChip({ chatId, willGo, shown, canSend, onSend, onPutInBox, onDone }: Props) {
  const { notes, held } = useReviewNotes(chatId);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  // An edit the tray could not save is only in its box: closing would lose it.
  const unsaved = useRef(false);
  const empty = !notes.length;

  useEffect(() => {
    if (empty || !shown) {
      setOpen(false);
    }
  }, [empty, shown]);

  if (empty) {
    return null;
  }

  const count = `${notes.length} ${notes.length === 1 ? "note" : "notes"}`;
  const button = "shrink-0 rounded px-1.5 py-1 hover:bg-content/8 focus-visible:outline-2 focus-visible:outline-accent";
  const holdLabel = held ? "Send notes with the next message" : "Hold notes back";

  return (
    <div
      ref={root}
      data-notes-chip
      className="mb-1 flex w-fit max-w-full items-center gap-1 rounded-md bg-content/5 pr-1 pl-0.5 text-xs text-content"
    >
      <button
        ref={opener}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`${button} min-w-0 truncate text-content/75`}
        onClick={() => {
          if (!open || !unsaved.current) {
            setOpen(!open);
          }
        }}
      >
        <span aria-live="polite">
          {count}
          {held ? <span className="text-content/50"> · held</span> : null}
          {!held && willGo ? (
            <span className="text-content/50"> · sent with your next message</span>
          ) : null}
        </span>
      </button>
      <button
        type="button"
        aria-label={holdLabel}
        title={holdLabel}
        className={button}
        onClick={() => setNotesHeld(chatId, !held)}
      >
        {held ? <Undo2 className="size-3" /> : <X className="size-3" />}
      </button>
      {open && shown ? (
        <NotesTray
          anchor={root}
          chatId={chatId}
          notes={notes}
          canSend={canSend}
          unsaved={unsaved}
          onSend={onSend}
          onPutInBox={onPutInBox}
          onClose={(reason) => {
            setOpen(false);
            if (reason === "escape") {
              opener.current?.focus();
            } else if (reason === "done") {
              onDone();
            }
          }}
        />
      ) : null}
    </div>
  );
}
