import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { UnifiedLine } from "../../source-control/model/unifiedDiff";
import type { UnifiedDiffFileModel } from "../../source-control/model/unifiedDiffDocument";
import { setViewedFiles, subscribeReview, trayNotes, viewedFiles } from "../model/noteTray";
import type { ReviewNote, ReviewNoteWhere } from "../model/reviewNotes";
import { isViewed, markViewed, unmarkViewed, type ViewedFiles } from "../model/viewedFiles";
import { capViewed, fileFingerprint, tickKeys } from "../model/viewTicks";

const NO_TICKS: ViewedFiles = {};
const NO_NOTES: readonly ReviewNote[] = [];
const never = () => () => {};

/** Which files are ticked as viewed. Saved with the chat, when there is one. */
export function useViewedTicks(chatId: string | undefined, files: readonly UnifiedDiffFileModel[]) {
  const subscribe = useCallback(
    (listener: () => void) => (chatId ? subscribeReview(chatId, listener) : never()),
    [chatId],
  );
  const saved = useSyncExternalStore(subscribe, () => (chatId ? viewedFiles(chatId) : NO_TICKS));
  const [local, setLocal] = useState(NO_TICKS);
  const [problem, setProblem] = useState(false);
  const viewed = chatId ? saved : local;
  const keys = useMemo(() => tickKeys(files), [files]);
  const viewedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const file of files) {
      const key = keys.get(file.id)!;
      // Only a file with a saved tick is worth reading through.
      if (Object.prototype.hasOwnProperty.call(viewed, key)) {
        const fingerprint = fileFingerprint(file);
        if (fingerprint && isViewed(viewed, key, fingerprint)) {
          ids.add(file.id);
        }
      }
    }
    return ids;
  }, [files, keys, viewed]);

  /** The file's new state, or nothing when it could not be saved. */
  const toggle = (file: UnifiedDiffFileModel): boolean | undefined => {
    const key = keys.get(file.id)!;
    const fingerprint = fileFingerprint(file);
    if (!fingerprint) {
      return undefined;
    }
    const now = chatId ? viewedFiles(chatId) : local;
    const tick = !isViewed(now, key, fingerprint);
    const next = capViewed(
      tick ? markViewed(now, key, fingerprint) : unmarkViewed(now, key, fingerprint),
      new Set(keys.values()),
    );
    if (!chatId) {
      setLocal(next);
      return tick;
    }
    const kept = setViewedFiles(chatId, next);
    setProblem(!kept);
    return kept ? tick : undefined;
  };

  return { viewedIds, toggle, problem };
}

export function noteLineKey(path: string, side: string, line: number | null): string {
  return `${path}\n${side}\n${line}`;
}

export function diffNoteWhere(path: string, line: UnifiedLine): ReviewNoteWhere {
  const side = line.kind === "add" || line.kind === "del" ? line.kind : "context";
  return { kind: "diff", path, side, line: side === "del" ? line.oldNumber : line.newNumber, quote: line.text };
}

/** How many of the chat's notes sit on each diff line. */
export function useLineNotes(chatId: string | undefined): ReadonlyMap<string, number> {
  const subscribe = useCallback(
    (listener: () => void) => (chatId ? subscribeReview(chatId, listener) : never()),
    [chatId],
  );
  const notes = useSyncExternalStore(subscribe, () => (chatId ? trayNotes(chatId) : NO_NOTES));
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const { where } of notes) {
      if (where.kind === "diff") {
        const key = noteLineKey(where.path, where.side, where.line);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }, [notes]);
}
