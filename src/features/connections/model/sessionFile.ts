import { isAttachmentFolder } from "../../sessions/model/attachments";
import type { Attachment } from "../../sessions/model/session";
import type { HostSession } from "./protocol";

/** The agent's pictures use their block id. Only the chat supplies the path. */
export function sessionFile(session: HostSession["session"], id: unknown): Attachment | undefined {
  if (typeof id !== "string") return;
  const blocks = session.earlier ? session.blocks.concat(session.earlier) : session.blocks;
  for (const block of blocks) {
    const file = block.attachments?.find(item => item.id === id);
    if (file) return isAttachmentFolder(file) ? undefined : file;
    if (block.role === "image" && block.id === id && block.image) {
      const { name, mimeType, size, path } = block.image;
      return { id, name, mimeType, kind: "image", size, path };
    }
  }
}
