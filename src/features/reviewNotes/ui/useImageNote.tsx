import type { ImageNoteArgs } from "../../../shared/ui/ImageLightbox";
import { LAYER } from "../../../shared/lib/layers";
import { basename } from "../../../platform/tauri/fs";
import { addTrayNote } from "../model/noteTray";
import { NoteBox } from "./NoteBox";
import { useReviewChat } from "./ReviewChat";

/** The lightbox's note box for one picture, or nothing where no chat is known. */
export function useImageNote(path: string) {
  const chat = useReviewChat();
  if (!chat) {
    return undefined;
  }
  return ({ anchor, point, onSaved, onClose }: ImageNoteArgs) => (
    <NoteBox
      anchor={anchor}
      layer={LAYER.dialogPopover}
      location={basename(path)}
      label={`Note on picture ${basename(path)}`}
      onSubmit={(body) => {
        const made = addTrayNote(chat.chatId, { kind: "image", path, point }, body);
        if (made) {
          onSaved();
        }
        return !!made;
      }}
      onDismiss={onClose}
    />
  );
}
