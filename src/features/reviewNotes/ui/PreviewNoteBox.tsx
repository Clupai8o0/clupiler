import { basename } from "../../../platform/tauri/fs";
import { addTrayNote } from "../model/noteTray";
import { chatPath, cutQuote } from "../model/noteText";
import { NoteBox } from "./NoteBox";
import type { ReviewChat } from "./ReviewChat";

export type PreviewNoteTarget = {
  anchor: DOMRect;
  /** The page's full path. */
  path: string;
  /** A problem the page reported. Only ever quoted, never used to pick anything. */
  problem?: string;
};

export function PreviewNoteBox({
  chat,
  target,
  onDismiss,
}: {
  chat: ReviewChat;
  target: PreviewNoteTarget;
  onDismiss: () => void;
}) {
  const path = chatPath(target.path, chat.cwd);
  return (
    <NoteBox
      anchor={target.anchor}
      side="bottom"
      location={path}
      label={`Note on preview ${basename(path)}`}
      onSubmit={(body) =>
        !!addTrayNote(
          chat.chatId,
          target.problem === undefined
            ? { kind: "preview", path }
            : { kind: "preview", path, quote: cutQuote(target.problem) },
          body,
        )
      }
      onDismiss={onDismiss}
    />
  );
}
