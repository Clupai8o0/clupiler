import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { HostProject } from "../src/features/connections/model/protocol";
import type { Block } from "../src/features/sessions/model/session";
import { fromHome, real } from "./access";
import { hostWorktrees } from "./git-worktrees";
import { existingPath } from "./workspace";

const MAX_SIZE = 100 * 1024 * 1024;
const MISSING = "This file isn't on the computer any more";
const CHANGED = "The file changed. Open it again.";

type MediaKind = "image" | "pdf" | "html" | "video" | "audio";
type Session = { projectId: string; blocks: Pick<Block, "role" | "text">[] };
type Lookup = (id: string) => Session | undefined;
type Params = Record<string, unknown>;

const media: Record<string, [MediaKind, string]> = {
  ".png": ["image", "image/png"],
  ".jpg": ["image", "image/jpeg"],
  ".jpeg": ["image", "image/jpeg"],
  ".gif": ["image", "image/gif"],
  ".webp": ["image", "image/webp"],
  ".bmp": ["image", "image/bmp"],
  ".ico": ["image", "image/x-icon"],
  ".tif": ["image", "image/tiff"],
  ".tiff": ["image", "image/tiff"],
  ".heic": ["image", "image/heic"],
  ".heif": ["image", "image/heif"],
  ".avif": ["image", "image/avif"],
  ".pdf": ["pdf", "application/pdf"],
  ".html": ["html", "text/html"],
  ".htm": ["html", "text/html"],
  ".svg": ["html", "image/svg+xml"],
  ".mp4": ["video", "video/mp4"],
  ".m4v": ["video", "video/mp4"],
  ".mov": ["video", "video/quicktime"],
  ".webm": ["video", "video/webm"],
  ".mkv": ["video", "video/x-matroska"],
  ".avi": ["video", "video/x-msvideo"],
  ".ogv": ["video", "video/ogg"],
  ".mpg": ["video", "video/mpeg"],
  ".mpeg": ["video", "video/mpeg"],
  ".3gp": ["video", "video/3gpp"],
  ".3g2": ["video", "video/3gpp2"],
  ".mp3": ["audio", "audio/mpeg"],
  ".wav": ["audio", "audio/wav"],
  ".m4a": ["audio", "audio/mp4"],
  ".aac": ["audio", "audio/aac"],
  ".flac": ["audio", "audio/flac"],
  ".ogg": ["audio", "audio/ogg"],
  ".oga": ["audio", "audio/ogg"],
  ".opus": ["audio", "audio/ogg"],
  ".aif": ["audio", "audio/aiff"],
  ".aiff": ["audio", "audio/aiff"],
};

const text: Record<string, string> = {
  ".txt": "text/plain", ".md": "text/markdown", ".markdown": "text/markdown",
  ".json": "application/json", ".xml": "application/xml", ".yaml": "text/yaml", ".yml": "text/yaml",
  ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".cjs": "text/javascript",
  ".csv": "text/csv", ".tsv": "text/tab-separated-values", ".toml": "application/toml",
};
const source = new Set([
  ".ts", ".tsx", ".jsx", ".rs", ".py", ".go", ".java", ".kt", ".kts", ".swift", ".c", ".h", ".cc", ".cpp",
  ".hpp", ".cs", ".rb", ".php", ".sh", ".bash", ".zsh", ".sql", ".lua", ".log", ".ini", ".conf", ".env",
  ".jsonl", ".jsonc", ".scss", ".vue", ".svelte", ".diff", ".patch", ".gradle", ".dart", ".mdx",
]);

function fits(kind: MediaKind, head: string): boolean {
  const brand = head.slice(4, 8) === "ftyp" ? head.slice(8, 12) : "";
  const mp4 = /^(?:isom|iso[2-9]|mp4[12]|dash|MSNV)$/.test(brand);
  switch (kind) {
    case "html":
      return true;
    case "pdf":
      return head.startsWith("%PDF-");
    case "image":
      return /^(?:avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(brand) ||
        /^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|BM|\0\0\x01\0|II\x2a\0|MM\0\x2a|RIFF....WEBP)/s.test(head);
    case "video":
      return mp4 || /^(?:qt  |M4V |avc1|3g[p2].)$/.test(brand) ||
        /^(?:\x1a\x45\xdf\xa3|RIFF....AVI |OggS|\0\0\x01[\xba\xb3]|....(?:moov|mdat))/s.test(head);
    case "audio":
      return mp4 || /^M4[ABP] $/.test(brand) || /^(?:ID3|RIFF....WAVE|OggS|fLaC|FORM....AIF[FC])/s.test(head) ||
        // MPEG Layer III or AAC with an ADTS header.
        /^\xff(?:[\xe2\xe3\xf2\xf3\xfa\xfb][\x10-\xef]|[\xf0\xf1\xf8\xf9].)/s.test(head);
  }
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function containingRoot(root: string, path: string) {
  if (inside(root, path)) {
    return root;
  }
  if (process.platform === "darwin") {
    // Accept the disk's second name only for the same directory. Never expand a file link here.
    const volume = "/System/Volumes/Data";
    const alias = root.startsWith(volume + "/") ? root.slice(volume.length) : volume + root;
    if (inside(alias, path) && real(alias) === real(root)) {
      return alias;
    }
  }
}

async function otherWorktree(cwd: string, folder: string, path: string) {
  const list = await hostWorktrees(cwd).catch(() => null);
  const trees = list?.worktrees.filter((tree) => !tree.missing) ?? [];
  // A checkout can be nested inside another. Only the closest one owns the path.
  const owner = (place: string) => {
    let closest: { tree: string; root: string } | undefined;
    for (const tree of trees) {
      const root = containingRoot(tree.path, place);
      if (root && (!closest || root.length > closest.root.length)) {
        closest = { tree: tree.path, root };
      }
    }
    return closest;
  };
  const target = owner(path);
  // Opening one subfolder of a checkout doesn't share its parent.
  if (target && target.tree !== owner(real(cwd))?.tree && target.tree !== owner(real(folder))?.tree) {
    return { root: target.root, owns: (actual: string) => owner(actual)?.tree === target.tree };
  }
}

// Read a reference the way the phone does (fileLink in FileLinks.kt): without a heading, query or line number.
function samePath(reference: string, path: string) {
  const raw = reference.replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
  const [bare, heading = ""] = raw.split(/#(.*)/s);
  const anchor = /^L\d+(?:-L\d+)?$/.test(heading) ? "#" + heading : "";
  const file = (bare.split("?")[0] + anchor).replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "");
  const wanted = spelled(path);
  return [raw, file].some((name) => spelled(name) === wanted || spelled(decoded(name)) === wanted);
}

function decoded(name: string) {
  try {
    return decodeURIComponent(name);
  } catch {
    // A literal percent sign can be part of a file name.
    return name;
  }
}

/** The phone writes C:\a and /C:/a as C:/a. A page linked as ~/a asks for its pictures by their full path. */
function spelled(name: string) {
  return /^\/?[a-z]:[/\\]/i.test(name) ? name.replace(/^\//, "").replaceAll("\\", "/") : fromHome(name);
}

function inProse(text: string, path: string) {
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0].replace(/^[([]/, "").replace(/[)\].,;:!?]{1,3}$/, "");
    if (samePath(word, path)) {
      return true;
    }
    // With spaces in an unquoted name, another word could be part of the name.
    const at = match.index + (/^file:\/\/(?:localhost(?=\/))?/i.exec(word)?.[0].length ?? 0);
    if (path.includes(" ") && text.startsWith(path, at) &&
        /^(?:$|[\r\n]|[.,;:!?](?:\s|$))/.test(text.slice(at + path.length))) {
      return true;
    }
  }
  return false;
}

// Record complete pairs so an unfinished link doesn't swallow a later one. A bracket in a link's title isn't one.
function parentheses(text: string) {
  const starts: number[] = [];
  const ends = new Map<number, number>();
  for (const { 0: token, index } of text.matchAll(/<[^<>\r\n]*>|(?<=\s)(["'])(?:\\.|(?!\]\(|\1)[^\\\r\n])*\1(?=\s*\))|[()\r\n]/g)) {
    if (token === "(") {
      starts.push(index);
    } else if (token === ")" && starts.length) {
      ends.set(starts.pop()!, index);
    } else if (token === "\r" || token === "\n") {
      starts.length = 0;
    }
  }
  return ends;
}

// Spaces in a link or code span belong to the name. Compare the entire destination.
function inMessage(text: string, path: string, quoted = false): boolean {
  if (!text.includes(path) && !text.includes(spelled(path)) && !/%|~\/|\b[a-z]:\\/i.test(text)) {
    return false;
  }
  const spans = /(?<![\w./~-])!?\[[^[\]\r\n]*\]\(|(?<!\S)\((?=file:\/\/|[/~.%])|\x60[^\x60\r\n]*\x60|<[^<>\r\n]*>|(?<!\w)(?:"[^"\r\n]*"|'[^'\r\n]*')/gi;
  let ends: Map<number, number> | undefined;
  let from = 0;
  for (let match = spans.exec(text); match; match = spans.exec(text)) {
    if (inProse(text.slice(from, match.index), path)) {
      return true;
    }
    const span = match[0];
    let ref = span.slice(1, -1);
    if (span.endsWith("(")) {
      ends ??= parentheses(text);
      const end = ends.get(spans.lastIndex - 1);
      if (end === undefined) {
        from = spans.lastIndex;
        continue;
      }
      ref = text.slice(spans.lastIndex, end).trim().replace(/\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/, "").replace(/^<(.*)>$/, "$1");
      spans.lastIndex = end + 1;
    } else if (!quoted && (span[0] === '"' || span[0] === "'") &&
        (ref.includes("](") || !/^(?:file:\/\/|[/~.%])/i.test(ref))) {
      // Search a quoted sentence for links, but keep a quoted path whole.
      if (inMessage(ref, path, true)) {
        return true;
      }
    }
    if (samePath(ref, path)) {
      return true;
    }
    from = spans.lastIndex;
  }
  return inProse(text.slice(from), path);
}

function mentioned(session: Session, path: string) {
  return session.blocks.some((block) =>
    block?.role === "assistant" && typeof block.text === "string" && inMessage(block.text, path));
}

function inGit(path: string) {
  return path.split(sep).some((part) => part.toLowerCase() === ".git");
}

function missing(): never {
  throw new Error(MISSING);
}

async function outsidePath(projectId: string, path: string, sent: string, id: unknown, lookup: Lookup) {
  if (typeof id !== "string" || !id || !media[extname(sent).toLowerCase()]) {
    return missing();
  }
  const session = lookup(id);
  if (!session || session.projectId !== projectId || !mentioned(session, sent)) {
    return missing();
  }
  const actual = await realpath(path);
  if (!media[extname(actual).toLowerCase()] || inGit(path) || inGit(actual)) {
    return missing();
  }
  return actual;
}

function fileStamp(info: BigIntStats) {
  return createHash("sha256").update([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")).digest("base64url").slice(0, 16);
}

async function bytesAt(file: FileHandle, offset: number, count: number) {
  const bytes = Buffer.alloc(count);
  let at = 0;
  while (at < count) {
    const { bytesRead } = await file.read(bytes, at, count - at, offset + at);
    if (!bytesRead) {
      throw new Error(CHANGED);
    }
    at += bytesRead;
  }
  return bytes;
}

async function readPart(file: FileHandle, path: string, actual: string, outside: boolean, params: Params) {
  const info = await file.stat({ bigint: true });
  // O_NOFOLLOW covers the last component. Verify the opened file and its parents too.
  const named = await lstat(actual, { bigint: true });
  if (info.ino !== named.ino || info.dev !== named.dev || await realpath(actual) !== actual) {
    return missing();
  }
  if (!info.isFile()) {
    if (!outside && info.isDirectory()) {
      throw new Error("This is a folder");
    }
    return missing();
  }
  const size = Number(info.size);
  const ext = basename(path).toLowerCase() === ".env" ? ".env" : extname(path).toLowerCase();
  const type = media[ext];
  if (outside) {
    // Even a later part must pass the same check before we reveal any metadata.
    const head = (await bytesAt(file, 0, Math.min(size, 16))).toString("latin1");
    if (!fits(type[0], head) || !fits(media[extname(actual).toLowerCase()][0], head)) {
      return missing();
    }
  }
  if (size > MAX_SIZE) {
    throw new Error("This file is too big to open on the phone");
  }
  const stamp = fileStamp(info);
  if (params.stamp != null && params.stamp !== stamp) {
    throw new Error(CHANGED);
  }
  const offset = params.offset;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > size) {
    throw new Error("Invalid file offset");
  }
  const cap = params.limit === 128 * 1024 ? params.limit : 512 * 1024;
  const bytes = await bytesAt(file, offset, Math.min(size - offset, cap - cap % 3));
  let binary = false;
  if (!type && !text[ext] && !source.has(ext)) {
    const sample = offset ? await bytesAt(file, 0, Math.min(size, 8192)) : bytes.subarray(0, 8192);
    binary = sample.includes(0);
  }
  const [kind, mime] = type ?? (binary ? ["other", "application/octet-stream"] : ["text", text[ext] ?? "text/plain"]);
  if (fileStamp(await file.stat({ bigint: true })) !== stamp) {
    throw new Error(CHANGED);
  }
  return { path, name: basename(path), kind, mime, size, stamp, offset: offset + bytes.length, data: bytes.toString("base64") };
}

export async function readHostAsset(
  project: Pick<HostProject, "id" | "cwd">,
  folder: string,
  params: Params,
  lookup: Lookup,
  hides: (path: string) => boolean,
) {
  const sent = params.path;
  if (typeof sent !== "string" || !sent || sent.length > 4096 || sent.includes("\0")) {
    return missing();
  }
  const path = resolve(folder, fromHome(sent));
  const selected = containingRoot(folder, path);
  const local = selected ?? containingRoot(project.cwd, path);
  const other = local ? undefined : await otherWorktree(project.cwd, folder, path);
  const root = local ?? other?.root;
  if (root && inGit(path)) {
    if (hides(path)) {
      return missing();
    }
    throw new Error("Path is outside the workspace");
  }
  const actual = root
    ? await existingPath(root, path, true).catch((error) => {
        if (error.message === "Path is outside the workspace" && !hides(path)) {
          throw error;
        }
        return missing();
      })
    : await outsidePath(project.id, path, sent, params.sessionId, lookup).catch(missing);
  const hidden = () => hides(actual) || (path !== actual && hides(path));
  if (hidden() || (other && !other.owns(actual))) {
    return missing();
  }
  // A pipe mustn't block the host before fstat can reject it.
  const file = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
  try {
    // The phone resolves a page's pictures and styles against this path, always with forward slashes.
    const displayPath = (selected ? relative(selected, path) : path).split(sep).join("/");
    return await readPart(file, displayPath, actual, !root, params);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) {
      return missing();
    }
    throw error;
  } finally {
    await file.close().catch(missing);
    if (hidden()) {
      missing();
    }
  }
}
