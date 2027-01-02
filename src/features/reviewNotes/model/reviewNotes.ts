import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

export type ReviewNoteWhere =
  | { kind: "diff"; path: string; line: number | null; side: "add" | "del" | "context"; quote: string }
  | { kind: "plan"; title: string; line: number | null; quote: string }
  | { kind: "image"; path: string; point: { x: number; y: number } | null }
  | { kind: "preview"; path: string; quote?: string };

export type ReviewNote = { id: string; where: ReviewNoteWhere; body: string; at: number };

export const MAX_NOTES = 200;
export const MAX_NOTE_CHARS = 8_000;
// Longer than any real path or plan title; a saved place past it is damage.
const MAX_PLACE_CHARS = 4_096;

const lineBreak = /\r\n?|\n/;

function cleanBody(body: string): string {
  return body.replace(/\r\n?/g, "\n").trim().slice(0, MAX_NOTE_CHARS);
}

export function addNote(
  notes: readonly ReviewNote[],
  where: ReviewNoteWhere,
  body: string,
  made: { id: string; at: number },
): readonly ReviewNote[] {
  const { id, at } = made;
  if (notes.length >= MAX_NOTES || !id.trim() || !Number.isFinite(at)) {
    return notes;
  }
  if (notes.some((note) => note.id === id)) {
    return notes;
  }
  const text = cleanBody(body);
  return text ? [...notes, { id, where, body: text, at }] : notes;
}

export function editNote(
  notes: readonly ReviewNote[],
  id: string,
  body: string,
): readonly ReviewNote[] {
  const text = cleanBody(body);
  if (!text) {
    return removeNote(notes, id);
  }
  const index = notes.findIndex((note) => note.id === id);
  if (index < 0 || notes[index].body === text) {
    return notes;
  }
  const next = notes.slice();
  next[index] = { ...notes[index], body: text };
  return next;
}

export function removeNote(notes: readonly ReviewNote[], id: string): readonly ReviewNote[] {
  const next = notes.filter((note) => note.id !== id);
  return next.length === notes.length ? notes : next;
}

// A backslash does not escape a backtick in a code span. A fence longer than
// any run of them does, with a space where the name starts or ends on one.
function codePath(path: string): string {
  const name = path.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  let longest = 0;
  for (const run of name.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  const fence = "`".repeat(longest + 1);
  // Markdown also trims one space from each end of a span that has both.
  const spaced = name.startsWith(" ") && name.endsWith(" ") && name.trim() !== "";
  const pad = name.startsWith("`") || name.endsWith("`") || spaced ? " " : "";
  return fence + pad + name + pad + fence;
}

export function noteLocation(where: ReviewNoteWhere): string {
  switch (where.kind) {
    case "diff": {
      const path = where.line === null ? where.path : `${where.path}:${where.line}`;
      return codePath(path) + (where.side === "del" ? " (deleted line)" : "");
    }
    case "plan": {
      const plan = `Plan ${JSON.stringify(where.title)}`;
      return where.line === null ? plan : `${plan}, line ${where.line}`;
    }
    case "image": {
      const picture = `Picture ${codePath(where.path)}`;
      if (!where.point) {
        return picture;
      }
      const { x, y } = where.point;
      return `${picture}, ${Math.round(x * 100)}% across, ${Math.round(y * 100)}% down`;
    }
    case "preview":
      return `Preview ${codePath(where.path)}`;
  }
}

const diffMarks = { add: "+", del: "-", context: " " };

export function formatReviewNotes(notes: readonly ReviewNote[]): string {
  if (!notes.length) {
    return "";
  }
  const lines = [`Review notes (${notes.length}):`];
  notes.forEach(({ where, body }, index) => {
    const number = `${index + 1}. `;
    // Indented as wide as its number, a line stays inside its own list item
    // whatever it says. Empty lines stay empty.
    const inside = " ".repeat(number.length);
    lines.push("", number + noteLocation(where));
    if (where.kind !== "image" && where.quote) {
      const mark = where.kind === "diff" ? diffMarks[where.side] : "";
      for (const line of where.quote.split(lineBreak)) {
        lines.push(`${inside}> ${mark}${line}`);
      }
      // Without this gap the note reads as more of the quoted text.
      lines.push("");
    }
    for (const line of body.split(lineBreak)) {
      lines.push(line ? inside + line : "");
    }
  });
  return lines.join("\n");
}

export function messageWithNotes(text: string, notes: readonly ReviewNote[]): string {
  return [text.trim(), formatReviewNotes(notes)].filter(Boolean).join("\n\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlace(value: unknown): value is string {
  return hasText(value) && value.length <= MAX_PLACE_CHARS;
}

function isCoordinate(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

// A bad line or point still leaves enough to tell which file the note is about.
function readWhere(value: unknown): ReviewNoteWhere | null {
  if (!isRecord(value)) {
    return null;
  }
  const { kind, path, title, side, point } = value;
  const quote = typeof value.quote === "string" ? value.quote.slice(0, MAX_NOTE_CHARS) : value.quote;
  const line = typeof value.line === "number" && Number.isInteger(value.line) && value.line > 0
    ? value.line
    : null;
  if (kind === "plan" && isPlace(title) && typeof quote === "string") {
    return { kind, title, line, quote };
  }
  if (!isPlace(path)) {
    return null;
  }
  if (kind === "diff" && typeof quote === "string") {
    if (side !== "add" && side !== "del" && side !== "context") {
      return null;
    }
    return { kind, path, line, side, quote };
  }
  if (kind === "image") {
    if (isRecord(point) && isCoordinate(point.x) && isCoordinate(point.y)) {
      return { kind, path, point: { x: point.x, y: point.y } };
    }
    return { kind, path, point: null };
  }
  if (kind === "preview") {
    if (quote !== undefined && typeof quote !== "string") {
      return null;
    }
    return quote === undefined ? { kind, path } : { kind, path, quote };
  }
  return null;
}

export function sanitizeReviewNotes(value: unknown): ReviewNote[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const notes: ReviewNote[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    const { id, at, body } = item;
    if (!hasText(id) || seen.has(id) || typeof body !== "string") {
      continue;
    }
    if (typeof at !== "number" || !Number.isFinite(at)) {
      continue;
    }
    const where = readWhere(item.where);
    const text = cleanBody(body);
    if (!where || !text) {
      continue;
    }
    notes.push({ id, where, body: text, at });
    seen.add(id);
    if (notes.length === MAX_NOTES) {
      break;
    }
  }
  return notes;
}

function compact(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function planLineOf(markdown: string, selected: string): number | null {
  const first = selected.split(lineBreak).find((line) => line.trim());
  if (!first) {
    return null;
  }

  // Use the parser's text nodes so literal marks in code and globs survive.
  let plan: Nodes;
  try {
    plan = fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    });
  } catch {
    // The parser gives up on a plan nested very deep, as the walk below can.
    return null;
  }
  const rows: { line: number; text: string; separator: string }[] = [];
  let newBlock = true;

  function visit(node: Nodes): void {
    if (
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "tableRow" ||
      node.type === "break"
    ) {
      newBlock = true;
    } else if (node.type === "tableCell" && !newBlock) {
      // A tab between selected cells counts as a space on the same line.
      rows[rows.length - 1].text += " ";
    }
    if ("children" in node) {
      node.children.forEach(visit);
      return;
    }
    if (node.type !== "text" && node.type !== "inlineCode" && node.type !== "code") {
      return;
    }
    if (!node.position) {
      return;
    }
    const { start, end } = node.position;
    // A fenced block starts on the fence, one line above its first visible line.
    let line = start.line;
    if (
      node.type === "code" &&
      (markdown.startsWith("```", start.offset) || markdown.startsWith("~~~", start.offset))
    ) {
      line += 1;
    } else if (node.type === "inlineCode" && start.line < end.line) {
      // Markdown trims one space or line break from each end of a padded code span.
      const span = markdown.slice(start.offset, end.offset);
      if (/^`+[\r\n]/.test(span) && /[ \r\n]`+$/.test(span) && node.value.trim()) {
        line += 1;
      }
    }
    for (const [index, part] of node.value.split(lineBreak).entries()) {
      const previous = rows[rows.length - 1];
      if (!newBlock && previous?.line === line) {
        previous.text += part;
      } else {
        // A closing code mark can be on the next line with no visible space before punctuation.
        let separator = "";
        if (newBlock || node.type === "code") {
          separator = "\n";
        } else if (index > 0 || /\s$/.test(previous.text) || /^\s/.test(part)) {
          separator = " ";
        }
        rows.push({ line, text: part, separator });
      }
      newBlock = false;
      line += 1;
    }
  }

  try {
    visit(plan);
  } catch {
    // A plan nested too deep to walk: the note is still made, without a line.
    return null;
  }
  const text = rows.map((row) => row.separator + compact(row.text));
  let offset = text.join("").indexOf(compact(first));
  if (offset < 0) {
    return null;
  }
  for (let i = 0; i < text.length; i += 1) {
    offset -= text[i].length;
    if (offset < 0) {
      return rows[i].line;
    }
  }
  return null;
}
