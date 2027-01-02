import { setImmediate } from "node:timers/promises";
import type { HostChat, HostProject, HostSessionSummary, UpdateSessionCommand } from "../src/features/connections/model/protocol";

type Params = Record<string, unknown>;

export function phonePatch(params: Params): UpdateSessionCommand["patch"] | { archived: false } {
  const { commandId, sessionId, projectId, title, pinned, muted, archived } = params;
  if (typeof commandId !== "string" || !commandId.trim() || typeof sessionId !== "string" ||
    typeof projectId !== "string" || Object.keys(params).length !== 4) throw new Error("Invalid request");
  if (typeof title === "string" && title.trim() && title.trim().length <= 200) return { title: title.trim() };
  if (typeof pinned === "boolean") return { pinned };
  if (typeof muted === "boolean") return { muted };
  if (typeof archived === "boolean") return { archived };
  throw new Error("Invalid request");
}

export function chatRow(row: HostSessionSummary): HostChat {
  const { id, projectId, title, harness, model, status, revision, runId, updatedAt, pinned,
    needsInput, draft, runtimeMode, line, request } = row;
  return { id, projectId, title, harness, model, status, revision, runId, updatedAt, pinned,
    needsInput, draft, runtimeMode, line, request, ...(row.background && { background: row.background }),
    ...(row.muted && { muted: true }),
    ...(row.waiting && { waiting: row.waiting }) };
}

/** Where the lowercase text has `word`, counted in the text itself: "İ" is longer in lowercase. */
function indexIn(text: string, lower: string, word: string) {
  const at = lower.indexOf(word);
  if (lower.length === text.length) return at;
  let start = 0;
  for (let passed = 0; start < text.length; start++) {
    passed += text[start].toLowerCase().length;
    if (passed > at) break;
  }
  return start;
}

function excerpt(text: string, at: number) {
  const start = Math.max(text.lastIndexOf("\n", at) + 1, at - 50);
  return text.slice(start, start + 140).split(/[\r\n]/, 1)[0].trim();
}

export async function searchChats(
  { query, limit = 50 }: Params,
  rows: HostSessionSummary[],
  projects: HostProject[],
  textOf: (id: string) => string,
) {
  if (typeof query !== "string" || !query.trim() || query.trim().length > 200 ||
    typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid request");
  const words = query.trim().toLowerCase().split(/\s+/);
  const names = new Map(projects.map(project => [project.id, project.name.toLowerCase()]));
  const chats: (HostChat & { match?: string })[] = [];
  const rest: { row: HostSessionSummary; words: string[] }[] = [];
  for (const row of rows.sort((a, b) => b.updatedAt - a.updatedAt)) {
    const title = row.title.toLowerCase();
    const missing = words.filter(word => !title.includes(word));
    if (missing.length) rest.push({ row, words: missing });
    else chats.push(chatRow(row));
    if (chats.length === limit) return chats;
  }
  let start = performance.now();
  for (const { row, words } of rest) {
    if (performance.now() - start > 15) {
      await setImmediate();
      start = performance.now();
    }
    const project = names.get(row.projectId) ?? "";
    const needed = words.filter(word => !project.includes(word));
    if (!needed.length) {
      chats.push(chatRow(row));
    } else {
      const text = textOf(row.id);
      const lower = text.toLowerCase();
      if (!needed.every(word => lower.includes(word))) continue;
      chats.push({ ...chatRow(row), match: excerpt(text, indexIn(text, lower, needed[0])) });
    }
    if (chats.length === limit) break;
  }
  return chats;
}
