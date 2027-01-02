import type { UnifiedDiffFileModel } from "../../source-control/model/unifiedDiffDocument";
import { splitHidden, type HideKinds } from "./fileKinds";
import { diffFingerprint, type ViewedFiles } from "./viewedFiles";

export const MAX_TICKS = 2_000;

const fingerprints = new WeakMap<object, string>();
const marks = { add: "+", del: "-", context: " ", hunk: "@" };

/** One diff's fingerprint, worked out once per file model. None while it loads. */
export function fileFingerprint(file: UnifiedDiffFileModel): string | undefined {
  const held = fingerprints.get(file);
  if (held !== undefined) {
    return held;
  }
  if (file.emptyMessage === "Loading…") {
    return undefined;
  }
  let text = "";
  for (const block of file.blocks) {
    for (const line of block.lines) {
      text += `${marks[line.kind]}${line.text}\n`;
    }
  }
  // A file with no lines to read (binary, too large) has only this to go on.
  text ||= `${file.binary}|${file.tooLarge}|${file.emptyMessage}|${file.additions}|${file.deletions}`;
  const made = diffFingerprint(text);
  fingerprints.set(file, made);
  return made;
}

/** The path inside the repo, so a folder above it named `build` does not count. */
export function diffRelativePath(file: { path: string; label: string }): string {
  const label = file.label.replace(/ \((Staged|Unstaged)\)$/, "");
  return file.path.endsWith(label) ? label : file.path;
}

/** Where each file's tick is saved: its path, unless two entries share one. */
export function tickKeys(files: readonly { id: string; path: string }[]): Map<string, string> {
  const uses = new Map<string, number>();
  for (const { path } of files) {
    uses.set(path, (uses.get(path) ?? 0) + 1);
  }
  return new Map(files.map(({ id, path }) => [id, uses.get(path)! > 1 ? `${path}\n${id}` : path]));
}

/** The list that was passed in comes back untouched when nothing is hidden. */
export function hideFiles<T extends { id: string; path: string; label: string }>(
  files: T[],
  hide: HideKinds,
  keepId?: string,
): { shown: T[]; hidden: T[] } {
  // A view of one file, like one picked from a turn's changes, would be empty.
  if (files.length <= 1) {
    return { shown: files, hidden: [] };
  }
  const split = splitHidden(
    files.map((file) => ({ path: diffRelativePath(file), file })),
    hide,
  );
  const gone = new Set(split.hidden.map((entry) => entry.file).filter((file) => file.id !== keepId));
  if (!gone.size) {
    return { shown: files, hidden: [] };
  }
  return {
    shown: files.filter((file) => !gone.has(file)),
    hidden: files.filter((file) => gone.has(file)),
  };
}

/** Over the limit, ticks for paths out of view go first, then the oldest. */
export function capViewed(viewed: ViewedFiles, current: ReadonlySet<string>, max = MAX_TICKS): ViewedFiles {
  const entries = Object.entries(viewed);
  let over = entries.length - max;
  if (over <= 0) {
    return viewed;
  }
  const drop = new Set<string>();
  for (const inView of [false, true]) {
    for (const [path] of entries) {
      if (over > 0 && current.has(path) === inView) {
        drop.add(path);
        over -= 1;
      }
    }
  }
  return Object.fromEntries(entries.filter(([path]) => !drop.has(path)));
}
