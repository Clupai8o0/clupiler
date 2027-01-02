export const GUIDE_MIN_FILES = 8;
export const GUIDE_WHY_CHARS = 200;

export type GuideFile = { path: string; additions: number; deletions: number };
export type ReadingGuide = { rows: { path: string; why: string }[]; missed: string[] };

export function canOfferGuide(fileCount: number): boolean {
  return fileCount >= GUIDE_MIN_FILES;
}

export function buildGuidePrompt(files: readonly GuideFile[]): string {
  return [
    "Put these changed files in the order a reviewer should read them.",
    "Include every file exactly once and give one short reason for each.",
    'Reply with JSON only in the form [{"path": "...", "why": "..."}].',
    "Do not change any file.",
    "",
    ...files.map(({ path, additions, deletions }) => {
      const name = path.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
      return `${name} (+${additions} -${deletions})`;
    }),
  ].join("\n");
}

// The agent may put prose around the list or use brackets inside a reason.
function* replyLists(reply: string): Generator<unknown[]> {
  let start = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < reply.length; i += 1) {
    const char = reply[i];
    if (quoted) {
      if (char === "\\") {
        i += 1;
      } else if (char === '"') {
        quoted = false;
      }
    } else if (char === "[") {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
    } else if (char === '"' && depth > 0) {
      quoted = true;
    } else if (char === "]" && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        try {
          yield JSON.parse(reply.slice(start, i + 1));
        } catch {
          // A bracketed aside can come before the guide.
        }
      }
    }
  }
}

function pathKey(path: string): string {
  return path.replace(/^\.\//, "");
}

export function parseGuide(reply: string, paths: readonly string[]): ReadingGuide | null {
  // Match either spelling, but keep the path the diff uses.
  const remaining = new Map(paths.map((path) => [pathKey(path), path]));
  const rows: ReadingGuide["rows"] = [];
  for (const list of replyLists(reply)) {
    for (const item of list) {
      if (!item || typeof item !== "object" || !("path" in item) || typeof item.path !== "string") {
        continue;
      }
      const key = pathKey(item.path);
      const path = remaining.get(key);
      if (!path) {
        continue;
      }
      remaining.delete(key);
      const why = "why" in item && typeof item.why === "string" ? item.why.trim() : "";
      rows.push({ path, why: why.slice(0, GUIDE_WHY_CHARS) });
    }
    if (rows.length) {
      return { rows, missed: [...remaining.values()] };
    }
  }
  return null;
}

export function guideOrder(guide: ReadingGuide, paths: readonly string[]): string[] {
  // Files that arrived after the guide go last, even if the diff puts them first.
  const remaining = new Set(paths);
  const order = [...guide.rows.map((row) => row.path), ...guide.missed];
  return [...order.filter((path) => remaining.delete(path)), ...remaining];
}
