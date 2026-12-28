import {
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readSync,
  writeSync,
  statSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import type { Attachment, Session } from "../src/features/sessions/model/session";
import type { RemoteAttachment } from "../src/features/connections/model/protocol";
import { sessionFile } from "../src/features/connections/model/sessionFile";
import type { HostStore } from "./store";

export const MAX_REMOTE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_CHUNK_BYTES = 512 * 1024;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function attachmentPath(store: HostStore, id: string): string {
  if (!UUID.test(id)) throw new Error("Invalid attachment ID");
  return join(store.attachmentDir, id);
}

/** An offset makes a repeated chunk safe when its HTTP response was lost. */
export function writeAttachmentChunk(
  store: HostStore,
  input: Record<string, unknown>,
): { offset: number } {
  if (typeof input.id !== "string") throw new Error("Invalid attachment ID");
  const path = attachmentPath(store, input.id);
  const offset = input.offset;
  const size = input.size;
  const encoded = input.data;
  if (
    !Number.isSafeInteger(offset) ||
    Number(offset) < 0 ||
    !Number.isSafeInteger(size) ||
    Number(size) < 0 ||
    Number(size) > MAX_REMOTE_ATTACHMENT_BYTES ||
    typeof encoded !== "string" ||
    encoded.length > Math.ceil(MAX_CHUNK_BYTES / 3) * 4 ||
    (encoded.length > 0 &&
      (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4))
  )
    throw new Error("Invalid attachment chunk");
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.length > MAX_CHUNK_BYTES ||
    Number(offset) + bytes.length > Number(size)
  )
    throw new Error("Invalid attachment chunk size");
  mkdirSync(store.attachmentDir, { recursive: true, mode: 0o700 });
  // Bind the total to the first part. A later request can't turn a prefix
  // into a complete file, or append bytes to a file already in a chat.
  const declared = path + ".size";
  if (existsSync(declared)) {
    if (readFileSync(declared, "utf8") !== String(size)) throw new Error("The file size changed. Attach it again.");
  } else {
    const previous = statSync(path, { throwIfNoEntry: false });
    if (previous && previous.size !== size) throw new Error("The file size changed. Attach it again.");
    if (!previous && offset !== 0) throw new Error("Attachment chunks are out of order");
    writeFileSync(declared, String(size), { mode: 0o600 });
  }
  const fd = openSync(path, Number(offset) === 0 ? "a+" : "r+", 0o600);
  try {
    const length = statSync(path).size;
    if (input.probe === true && offset === 0 && !bytes.length) {
      const now = new Date();
      utimesSync(path, now, now);
      return { offset: length };
    }
    if (length === Number(offset)) {
      if (writeSync(fd, bytes, 0, bytes.length, Number(offset)) !== bytes.length) {
        throw new Error("Could not save the entire file. Try sending again.");
      }
    } else if (length >= Number(offset) + bytes.length) {
      const existing = Buffer.alloc(bytes.length);
      readSync(fd, existing, 0, existing.length, Number(offset));
      if (!existing.equals(bytes))
        throw new Error("Attachment retry does not match uploaded bytes");
    } else {
      throw new Error("Attachment chunks are out of order");
    }
    return { offset: Number(offset) + bytes.length };
  } finally {
    closeSync(fd);
  }
}

export function parseRemoteAttachments(value: unknown): RemoteAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20)
    throw new Error("Invalid attachments");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("Invalid attachment");
    const v = entry as Record<string, unknown>;
    if (
      typeof v.id !== "string" || !UUID.test(v.id) ||
      typeof v.name !== "string" ||
      !v.name.trim() ||
      v.name.length > 255 ||
      typeof v.mimeType !== "string" ||
      !v.mimeType.trim() ||
      v.mimeType.length > 128 ||
      typeof v.kind !== "string" || !["image", "audio", "file"].includes(v.kind) ||
      !Number.isSafeInteger(v.size) ||
      Number(v.size) < 0 ||
      Number(v.size) > MAX_REMOTE_ATTACHMENT_BYTES
    )
      throw new Error("Invalid attachment");
    return {
      id: v.id as string,
      name: v.name,
      mimeType: v.mimeType,
      kind: v.kind as RemoteAttachment["kind"],
      size: v.size as number,
    };
  });
}

export function resolveAttachments(
  store: HostStore,
  refs: RemoteAttachment[],
): (Attachment & { path: string })[] {
  return refs.map((ref) => {
    const path = attachmentPath(store, ref.id);
    if (statSync(path, { throwIfNoEntry: false })?.size !== ref.size ||
        (existsSync(path + ".size") && readFileSync(path + ".size", "utf8") !== String(ref.size)))
      throw new Error(`The upload of ${ref.name} is incomplete. Try sending again.`);
    return { ...ref, path };
  });
}

export function sentFile(session: Session, id: unknown): RemoteAttachment {
  const file = sessionFile(session, id);
  if (!file) throw new Error("Attachment not found");
  const { name, mimeType, kind, size } = file;
  return { id: file.id, name, mimeType, kind, size };
}

/** Reads only an attachment already accepted into this session. Paths supplied
 * by the client are never used, and each response stays below the RPC cap. */
export function readAttachmentChunk(store: HostStore, input: Record<string, unknown>, mirrored?: Session) {
  const session = mirrored ?? store.session(String(input.sessionId ?? "")).session;
  const file = sentFile(session, input.id);
  // A picture made by this engine may have no upload. Never open a window's path here.
  if (!mirrored && file.kind === "image" && !existsSync(attachmentPath(store, file.id))) {
    const image = session.blocks.find(block => block.role === "image" && block.id === file.id)?.image;
    if (image) return readPart(image.path, file.size, input.offset, input.limit);
  }
  return readUpload(store, file, input.offset, input.limit);
}

export function readUpload(store: HostStore, attachment: RemoteAttachment, offset: unknown, limit?: unknown) {
  const [{ path }] = resolveAttachments(store, [attachment]);
  return readPart(path, attachment.size, offset, limit);
}

function readPart(path: string, size: number, offset: unknown, limit?: unknown) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REMOTE_ATTACHMENT_BYTES)
    throw new Error("This file is too large or has an invalid size.");
  if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > size)
    throw new Error("Invalid attachment offset");
  // Non-final chunks are divisible by three, so the client can join base64.
  const cap = limit === 128 * 1024 ? limit : MAX_CHUNK_BYTES;
  const bytes = Buffer.alloc(Math.min(3 * Math.floor(cap / 3), size - Number(offset)));
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("Attachment not found");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== size) throw new Error("The file has changed.");
    const read = readSync(fd, bytes, 0, bytes.length, Number(offset));
    if (read !== bytes.length) throw new Error("The file could not be read. Try again.");
    return { data: bytes.toString("base64"), offset: Number(offset) + read, size };
  } finally { closeSync(fd); }
}

/** A window's published tail can disappear while its full history still uses the original path. */
export function keepUploads(store: HostStore, files: Pick<RemoteAttachment, "id" | "size">[]) {
  for (const { id } of files) {
    writeFileSync(attachmentPath(store, id) + ".sent", "", { mode: 0o600 });
  }
}

export function uploadKept(store: HostStore, id: string) {
  return existsSync(attachmentPath(store, id) + ".sent");
}

/** Back to an ordinary upload: usable for a retry, cleaned up after a day. */
export function releaseUploads(store: HostStore, files: Pick<RemoteAttachment, "id">[]) {
  for (const { id } of files) rmSync(attachmentPath(store, id) + ".sent", { force: true });
}

export function protectSession(session: Session, expired: Set<string>) {
  for (const row of [...session.blocks, ...("earlier" in session && Array.isArray(session.earlier) ? session.earlier : []), ...(session.queuedMessages ?? [])]) {
    if (!row || typeof row !== "object") continue;
    if ("role" in row && row.role === "image" && row.image && typeof row.id === "string") expired.delete(row.id.toLowerCase());
    for (const file of Array.isArray(row.attachments) ? row.attachments : []) {
      // One damaged chat must not end the cleanup of all.
      if (typeof file?.id === "string") expired.delete(file.id.toLowerCase());
    }
  }
}

export function sweepUploads(store: HostStore, protect: (expired: Set<string>) => void, now = Date.now()) {
  if (!existsSync(store.attachmentDir)) return;
  const expired = new Set<string>();
  for (const id of readdirSync(store.attachmentDir)) {
    if (!UUID.test(id)) continue;
    const path = attachmentPath(store, id);
    if (!existsSync(path + ".sent") && statSync(path).mtimeMs <= now - 86_400_000) expired.add(id.toLowerCase());
  }
  if (!expired.size) return;
  protect(expired);
  // Stream snapshots only when there are candidates. Drafts are user blocks.
  for (const row of store.db.prepare(`SELECT snapshot FROM sessions
    WHERE instr(snapshot, 'attachments') OR instr(snapshot, '"image":')`).iterate()) {
    protectSession(JSON.parse(String(row.snapshot)).session, expired);
  }
  for (const id of readdirSync(store.attachmentDir)) {
    if (!expired.has(id.toLowerCase())) continue;
    const path = attachmentPath(store, id);
    rmSync(path, { force: true });
    rmSync(path + ".size", { force: true });
  }
}
