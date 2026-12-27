import { invoke } from "@tauri-apps/api/core";
import type { HostCommand } from "../../connections/model/protocol";
import { MAX_ATTACHMENTS, MAX_EMBED_BYTES } from "../../sessions/model/attachments";
import type { Attachment } from "../../sessions/model/session";

type Part = { size: number; path?: string; data?: string; offset?: number };
const MAX_PART_CHARS = 4 * Math.ceil(512 * 1024 / 3);

// A remote host may only supply bytes. A path is meaningful (and trusted)
// exclusively in a response from this computer's own engine.
export async function phoneAttachments(
  command: Extract<HostCommand, { type: "send" }>,
  here: boolean,
  request: (id: string, offset: number) => Promise<unknown>,
): Promise<Attachment[]> {
  const refs = command.attachments ?? [];
  const files: Attachment[] = [];
  if (refs.length > MAX_ATTACHMENTS) throw new Error("Choose up to 20 files.");
  for (const { id, kind, mimeType, name, size } of refs) {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_EMBED_BYTES) throw new Error("Invalid file size.");
    let path: string;
    if (here) {
      const local = await request(id, 0) as Part;
      if (!local.path || local.size !== size) throw new Error("The local file is incomplete.");
      path = local.path;
    } else {
      const parts: string[] = [];
      let offset = 0;
      do {
        const part = await request(id, offset) as Part;
        const { data, offset: end } = part;
        if (part.size !== size || typeof data !== "string" || data.length > MAX_PART_CHARS ||
          typeof end !== "number" || end > size || (size > 0 && end <= offset) ||
          (end < size && data.includes("=")) || atob(data).length !== end - offset) {
          throw new Error("The download is incomplete.");
        }
        parts.push(data);
        offset = end;
      } while (offset < size);
      path = await invoke<string>("write_attachment", { name, data: parts.join("") });
    }
    if (!path) throw new Error("Could not save the file.");
    files.push({ id, kind, mimeType, name, size, path });
  }
  if (files.length) {
    const saved = await invoke<{ size: number; isDir: boolean }[]>("inspect_paths", {
      paths: files.map(file => file.path),
    });
    if (files.some((file, i) => saved[i]?.size !== file.size || saved[i].isDir)) {
      throw new Error("The saved file is incomplete.");
    }
  }
  // The runtime persists its queue. App prepares image bytes at provider delivery.
  return files;
}
