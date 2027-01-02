import { useEffect, useRef } from "react";
import { MessageSquarePlus } from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import {
  formatEditorSelectionReference,
  type EditorCodeSelection,
} from "../model/editorSelection";
import { requestAddToChat } from "../../sessions/model/quoteDraft";

export type EditorSelectionTarget = EditorCodeSelection & {
  anchor: DOMRect;
  /** Set for a selection on removed lines of a git diff: their own text. */
  deleted?: string[];
};

const ACTION =
  "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 font-sans text-[13px] leading-none text-content outline-none ring-accent/40 hover:bg-content/5 focus-visible:ring-2";

export function EditorSelectionMenu({
  selection,
  onAddNote,
  onDismiss,
}: {
  selection: EditorSelectionTarget | null;
  /** Passing this offers "Add note". */
  onAddNote?: (selection: EditorSelectionTarget) => void;
  onDismiss: () => void;
}) {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  // A rect captured from CodeMirror is in viewport coordinates. Once the
  // editor moves, dismiss the action instead of leaving it over stale text.
  useEffect(() => {
    if (!selection) return;
    const dismiss = () => onDismissRef.current();
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [selection]);

  if (!selection) return null;
  // A deleted line is not in the file, so there is no line to point the chat at.
  const inFile = selection.deleted === undefined;
  if (!inFile && !onAddNote) return null;

  return (
    <Popover
      anchor={selection.anchor}
      side="top"
      align="center"
      gap={6}
      onDismiss={onDismiss}
      role="toolbar"
      aria-label="Selected code actions"
      className="p-1"
    >
      {onAddNote ? (
        <button
          type="button"
          data-editor-note=""
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onAddNote(selection);
            onDismiss();
          }}
          className={ACTION}
        >
          <MessageSquarePlus aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          Add note
        </button>
      ) : null}
      {inFile ? (
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          requestAddToChat(formatEditorSelectionReference(selection), "plain");
          onDismiss();
        }}
        className={ACTION}
      >
        <MessageSquarePlus
          aria-hidden="true"
          className="size-3.5"
          strokeWidth={1.75}
        />
        Add to chat
      </button>
      ) : null}
    </Popover>
  );
}
