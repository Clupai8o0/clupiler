import { isAttachmentFolder, persistableAttachment } from "../../sessions/model/attachments";
import type { Block } from "../../sessions/model/session";

// A phone reads all of it again with every update of a running chat.
export const MAX_EARLIER = 100;
const MAX_BYTES = 16 * 1024;
const encoder = new TextEncoder();
const bytes = (block: Block) => encoder.encode(JSON.stringify(block)).length;

/** Brackets with [plain] and more brackets inside. */
function nested(plain: string, depth = 5): string {
  return `\\((?:${plain}${depth ? `|${nested(plain, depth - 1)}` : ""})*\\)`;
}

// Take a labelled link whole, with its title, before looking for addresses inside it.
const PART = new RegExp([
  String.raw`!?\[[^[\]]*\]\(\s*(?=\S)(<[^<>]+>|(?:[^\s()<>]|\s+(?=\S)|${nested("[^()]")})+?)(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?\s*\)`,
  "`([^`]+)`",
  String.raw`(?<![a-z0-9])(https?:\/\/(?:[^\s<>"'` + "`" + String.raw`“”‘’()]|${nested(String.raw`[^\s()]`)})+)`,
].join("|"), "gi");
// The phone lists only these from code. Every other file there is one the agent worked on.
const SITE = /^https?:\/\/\S+$/i;
const SITE_LINK = /^<?\s*https?:\/\//i;
const MEDIA = /^(?!-)[^\s*?[\]{}()<>|="']+\.(?:html?|svg|pdf|png|jpe?g|gif|webp|bmp|ico|tiff?|hei[cf]|avif|mp4|m4v|mov|webm|mkv|avi|ogv|mpe?g|3g[p2]|mp3|wav|m4a|aac|flac|og[ag]|opus|aiff?)(?::\d+(?::\d+)?)?(?:#[^\s?]*)?$/i;

/** Sentences end right after an address, and brackets can lie around it. */
function trimmed(url: string) {
  const open = { ")": "(", "]": "[", "}": "{" };
  const extra = Object.fromEntries(Object.entries(open)
    .map(([close, start]) => [close, url.split(close).length - url.split(start).length]));
  let end = url.length;
  while (end && (".,:;!?*_".includes(url[end - 1]) || extra[url[end - 1]]-- > 0)) end--;
  return url.slice(0, end);
}

/** What the phone lists from a message: the web addresses a person typed, and also the assistant's files. */
function openableParts(text: string, typed: boolean) {
  const parts = new Set<string>();
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const marker = typed ? null : /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    for (const [part, target, code, url] of line.matchAll(PART)) {
      if (code && !SITE.test(code) && (typed || !MEDIA.test(code))) continue;
      if (target && typed && !SITE_LINK.test(target)) continue;
      const value = url ? trimmed(url) : part;
      if (value.endsWith("://")) continue;
      parts.delete(value);
      parts.add(value);
    }
  }
  return [...parts];
}

// Streaming replaces changed blocks. Cache misses too, including long tool output.
type Reduced = { block: Block; parts: string[]; size: number };
const cache = new WeakMap<Block, Reduced | null>();

function reduced(source: Block) {
  const cached = cache.get(source);
  if (cached !== undefined) return cached;
  const { id, role, text } = source;
  if (source.internal || source.draft || source.streaming) {
    cache.set(source, null);
    return null;
  }
  const parts = role === "user" || role === "assistant" ? openableParts(text, role === "user") : [];
  const attachments = source.attachments?.filter(file => !isAttachmentFolder(file)).map(persistableAttachment);
  const image = role === "image" && source.image;
  const block = { id, role, text: parts.join("\n"), ...(attachments?.length && { attachments }), ...(image && { image }) };
  const result = parts.length || attachments?.length || image ? { block, parts, size: bytes(block) } : null;
  cache.set(source, result);
  return result;
}

export function earlierBlocks(blocks: Block[], published: Block[]): Block[] | undefined {
  if (blocks.length === published.length) return;
  const ids = new Set(published.map(block => block.id));
  const seen = new Set<string>();
  const earlier: Block[] = [];
  let remaining = MAX_BYTES - 2; // brackets
  for (let i = blocks.length - 1; i >= 0 && earlier.length < MAX_EARLIER; i--) {
    const item = reduced(blocks[i]);
    if (!item) continue;
    const { block, parts } = item;
    if (!ids.has(block.id)) {
      const fresh = parts.filter(part => !seen.has(part));
      if (!fresh.length && !block.attachments && !block.image) continue;
      const row = fresh.length === parts.length ? block : { ...block, text: fresh.join("\n") };
      const size = (row === block ? item.size : bytes(row)) + (earlier.length ? 1 : 0);
      if (size > remaining) continue;
      remaining -= size;
      earlier.push(row);
    }
    for (const part of parts) seen.add(part);
  }
  return earlier.length ? earlier.reverse() : undefined;
}
