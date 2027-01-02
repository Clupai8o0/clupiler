export type ViewedFiles = Readonly<Record<string, string>>;
type FileDiff = { path: string; fingerprint: string };

export function diffFingerprint(text: string): string {
  // FNV-1a over the string as it is, so a large diff needs no byte buffer.
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  // Seven base-36 digits keep the hash separate from the length.
  return text.length.toString(36) + (hash >>> 0).toString(36).padStart(7, "0");
}

// One path can be ticked in more than one diff of a chat (two commits, or the
// working tree and a commit): its ticks sit side by side, newest last.
export const MAX_MARKS = 4;

function marksOf(viewed: ViewedFiles, path: string): string[] {
  return Object.prototype.hasOwnProperty.call(viewed, path) ? viewed[path].split(" ").filter(Boolean) : [];
}

export function isViewed(viewed: ViewedFiles, path: string, fingerprint: string): boolean {
  return marksOf(viewed, path).includes(fingerprint);
}

export function markViewed(viewed: ViewedFiles, path: string, fingerprint: string): ViewedFiles {
  if (isViewed(viewed, path, fingerprint)) {
    return viewed;
  }
  return { ...viewed, [path]: [...marksOf(viewed, path), fingerprint].slice(-MAX_MARKS).join(" ") };
}

/** Takes one diff's tick off the path, or every tick when none is named. */
export function unmarkViewed(viewed: ViewedFiles, path: string, fingerprint?: string): ViewedFiles {
  if (!Object.prototype.hasOwnProperty.call(viewed, path)) {
    return viewed;
  }
  const marks = marksOf(viewed, path);
  const kept = fingerprint === undefined ? [] : marks.filter((mark) => mark !== fingerprint);
  if (kept.length && kept.length === marks.length) {
    return viewed;
  }
  const next = { ...viewed };
  if (kept.length) {
    next[path] = kept.join(" ");
  } else {
    delete next[path];
  }
  return next;
}

export function viewedCount(viewed: ViewedFiles, files: readonly FileDiff[]): number {
  let count = 0;
  for (const { path, fingerprint } of files) {
    if (isViewed(viewed, path, fingerprint)) {
      count += 1;
    }
  }
  return count;
}

export function pruneViewed(viewed: ViewedFiles, files: readonly FileDiff[]): ViewedFiles {
  const entries = Object.entries(viewed);
  if (!entries.length) {
    return viewed;
  }
  const current = new Set<string>();
  for (const { path, fingerprint } of files) {
    if (isViewed(viewed, path, fingerprint)) {
      current.add(path);
    }
  }
  const kept = entries.filter(([path]) => current.has(path));
  return kept.length === entries.length ? viewed : Object.fromEntries(kept);
}

export function sanitizeViewed(value: unknown): ViewedFiles {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const entries = Object.entries(value).filter(
    ([path, fingerprint]) => path.trim() && typeof fingerprint === "string" && fingerprint.trim(),
  );
  return Object.fromEntries(entries);
}
