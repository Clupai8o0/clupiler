import type { PopoverAnchor } from "../../../shared/ui/Popover";
import { diffCommentLocation, formatDiffComment } from "../model/diffComment";
import { requestAddToChat } from "../../sessions/model/quoteDraft";
import type { UnifiedLine } from "../model/unifiedDiff";
import { addTrayNote } from "../../reviewNotes/model/noteTray";
import { NoteBox } from "../../reviewNotes/ui/NoteBox";
import { diffNoteWhere } from "../../reviewNotes/ui/useDiffReview";

export type DiffCommentComposerTarget = {
  line: UnifiedLine;
  anchor: PopoverAnchor;
};

export function DiffCommentComposer({
  chatId,
  path,
  target,
  onDismiss,
}: {
  /** The chat whose notes tray takes the comment. Without one it is pasted. */
  chatId?: string;
  path: string;
  target: DiffCommentComposerTarget;
  onDismiss: () => void;
}) {
  const location = diffCommentLocation({ path, line: target.line });
  const addToChat = (comment: string) => {
    const text = formatDiffComment({ path, line: target.line }, comment);
    if (!text) return false;
    requestAddToChat(text, "plain");
    return true;
  };

  return (
    <NoteBox
      anchor={target.anchor}
      location={location}
      label={`Comment on ${location}`}
      cancelLabel="Cancel comment"
      placeholder="Leave a comment…"
      submitLabel={chatId ? "Add note" : "Add to chat"}
      limit={chatId ? undefined : Infinity}
      onSubmit={(comment) =>
        chatId ? !!addTrayNote(chatId, diffNoteWhere(path, target.line), comment) : addToChat(comment)
      }
      secondary={chatId ? { label: "Put in message box", run: addToChat } : undefined}
      onDismiss={onDismiss}
    />
  );
}
