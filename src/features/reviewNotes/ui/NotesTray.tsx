import { useEffect, useRef, useState, type RefObject } from "react";
import { isImeComposition } from "../../../shared/lib/keyboard";
import { Popover } from "../../../shared/ui/Popover";
import { editTrayNote, notesSent, removeTrayNote, trayNotes } from "../model/noteTray";
import { MAX_NOTE_CHARS, noteLocation, type ReviewNote } from "../model/reviewNotes";

type Props = {
  anchor: RefObject<HTMLElement | null>;
  chatId: string;
  notes: readonly ReviewNote[];
  canSend: boolean;
  /** Set while an edit differs from what is saved. */
  unsaved: RefObject<boolean>;
  onSend: (notes: readonly ReviewNote[]) => boolean;
  onPutInBox: (notes: readonly ReviewNote[]) => boolean;
  /** `done` means the person emptied the tray. */
  onClose: (reason: "escape" | "outside" | "done") => void;
};

const TOO_LONG = "This is too long to save. Shorten it.";

const ghost = "rounded-md px-2 py-1 text-content/75 hover:bg-content/8 focus-visible:outline-2 focus-visible:outline-accent";

function firstLine(quote: string): string {
  return quote.split(/\r\n?|\n/).find((line) => line.trim()) ?? "";
}

export function NotesTray({
  anchor,
  chatId,
  notes,
  canSend,
  unsaved,
  onSend,
  onPutInBox,
  onClose,
}: Props) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [problem, setProblem] = useState("");
  const [confirming, setConfirming] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);

  const edited = editing ? notes.find((note) => note.id === editing.id) : undefined;
  unsaved.current = !!editing && !!edited && editing.text !== edited.body;
  useEffect(() => () => { unsaved.current = false; }, [unsaved]);

  // A closed editor or a deleted row takes the focus with it: put it back.
  useEffect(() => {
    const label = focusNext.current;
    if (label === null) {
      return;
    }
    focusNext.current = null;
    const target = surface.current?.querySelector<HTMLElement>(`[aria-label="${label}"]`);
    (target ?? surface.current)?.focus();
  });

  function cancelEdit(number: number) {
    focusNext.current = `Edit note ${number}`;
    setEditing(null);
    setProblem("");
  }

  /** False when the edit could not be saved: the box keeps the text. */
  function saveEdit(): boolean {
    if (!editing || !unsaved.current) {
      setEditing(null);
      setProblem("");
      return true;
    }
    // The tray would cut a longer note short without saying so.
    const fits = editing.text.trim().length <= MAX_NOTE_CHARS;
    if (!fits || !editTrayNote(chatId, editing.id, editing.text)) {
      setProblem(TOO_LONG);
      return false;
    }
    unsaved.current = false;
    setEditing(null);
    setProblem("");
    return true;
  }

  function startEdit(note: ReviewNote) {
    if (editing?.id !== note.id && saveEdit()) {
      setEditing({ id: note.id, text: note.body });
    }
  }

  function send() {
    if (!saveEdit()) {
      return;
    }
    const notes = trayNotes(chatId);
    // The open edit emptied the last note: there is nothing left to send.
    if (!notes.length) {
      onClose("done");
      return;
    }
    if (onSend(notes)) {
      onClose("done");
    } else {
      setProblem("Could not send right now. Your notes are still here.");
    }
  }

  function putInBox() {
    if (!saveEdit()) {
      return;
    }
    const notes = trayNotes(chatId);
    if (!notes.length) {
      onClose("done");
      return;
    }
    if (onPutInBox(notes)) {
      onClose("done");
    } else {
      setProblem("The notes are too long to fit in the message box.");
    }
  }

  function deleteAll() {
    notesSent(chatId, notes.map((note) => note.id));
    onClose("done");
  }

  return (
    <Popover
      anchor={anchor}
      side="top"
      align="start"
      width={420}
      maxHeight={Math.round(window.innerHeight / 2)}
      autoFocus
      tabIndex={-1}
      ref={surface}
      role="dialog"
      aria-label="Review notes"
      data-notes-tray
      className="flex flex-col gap-2 p-2 text-xs text-content"
      onDismiss={(reason) => {
        if (reason === "escape") {
          const index = notes.findIndex((note) => note.id === editing?.id);
          if (index >= 0) {
            cancelEdit(index + 1);
          } else {
            onClose("escape");
          }
        } else if (!unsaved.current) {
          onClose("outside");
        }
      }}
    >
      <ol className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {notes.map((note, index) => {
          const number = index + 1;
          const { where } = note;
          const quote = where.kind === "image" ? "" : firstLine(where.quote ?? "");
          return (
            <li key={note.id} data-note-row={note.id} className="flex shrink-0 gap-1.5">
              <span className="w-5 shrink-0 text-right text-content/40 tabular-nums">{number}.</span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-content/50">{noteLocation(where)}</div>
                {quote ? <div className="truncate font-mono text-content/50">{quote}</div> : null}
                {editing?.id === note.id ? (
                  <textarea
                    autoFocus
                    aria-label={`Text of note ${number}`}
                    rows={Math.min(8, editing.text.split("\n").length + 1)}
                    value={editing.text}
                    className="mt-1 block w-full resize-none rounded-md border border-content/15 bg-transparent px-1.5 py-1 outline-none focus:border-content/30"
                    onChange={(event) => setEditing({ id: note.id, text: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.shiftKey || isImeComposition(event.nativeEvent)) {
                        return;
                      }
                      event.preventDefault();
                      event.stopPropagation();
                      if (saveEdit()) {
                        focusNext.current = `Edit note ${number}`;
                      }
                    }}
                  />
                ) : (
                  <p
                    data-note-text
                    className="cursor-text whitespace-pre-wrap break-words"
                    onClick={() => startEdit(note)}
                  >
                    {note.body}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-start">
                <button
                  type="button"
                  aria-label={`Edit note ${number}`}
                  className={ghost}
                  onClick={() => startEdit(note)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  aria-label={`Delete note ${number}`}
                  className={ghost}
                  onClick={() => {
                    removeTrayNote(chatId, note.id);
                    if (notes.length === 1) {
                      onClose("done");
                    } else {
                      focusNext.current = `Edit note ${Math.min(number, notes.length - 1)}`;
                    }
                  }}
                >
                  Delete
                </button>
              </div>
            </li>
          );
        })}
      </ol>
      {problem ? <p role="alert" className="shrink-0 text-red-400">{problem}</p> : null}
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <button
          type="button"
          data-notes-send
          disabled={!canSend}
          className="primary-action rounded-md px-2.5 py-1 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40"
          onClick={send}
        >
          Send notes
        </button>
        <button type="button" className={ghost} onClick={putInBox}>
          Put in message box
        </button>
        <button
          type="button"
          className={`${ghost} ml-auto ${confirming ? "text-red-400" : ""}`}
          onClick={(event) => {
            if (confirming) {
              deleteAll();
              return;
            }
            // WebKit does not focus a clicked button, and blur is what resets this.
            event.currentTarget.focus();
            setConfirming(true);
          }}
          onBlur={() => setConfirming(false)}
        >
          {confirming ? `Delete ${notes.length} ${notes.length === 1 ? "note" : "notes"}?` : "Delete all"}
        </button>
      </div>
    </Popover>
  );
}
