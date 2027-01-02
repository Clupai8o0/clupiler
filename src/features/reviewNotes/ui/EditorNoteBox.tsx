import { addTrayNote } from "../model/noteTray";
import { chatPath, cutQuote } from "../model/noteText";
import { NoteBox } from "./NoteBox";
import type { ReviewChat } from "./ReviewChat";

export type EditorNoteTarget = {
  anchor: DOMRect;
  line: number;
  side: "add" | "del" | "context";
  lines: string[];
};

export function EditorNoteBox({
  chat,
  path,
  target,
  onDismiss,
}: {
  chat: ReviewChat;
  path: string;
  target: EditorNoteTarget;
  onDismiss: () => void;
}) {
  const { line, side, lines } = target;
  const file = chatPath(path, chat.cwd);
  return (
    <NoteBox
      anchor={target.anchor}
      side="bottom"
      location={`${file}:${line}`}
      label={`Note on ${file}:${line}`}
      onSubmit={(body) =>
        !!addTrayNote(
          chat.chatId,
          { kind: "diff", path: file, line, side, quote: cutQuote(lines.slice(0, 5).join("\n")) },
          body,
        )
      }
      onDismiss={onDismiss}
    />
  );
}
