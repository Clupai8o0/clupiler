import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ARCHIVE_UNDO_MS,
  archiveUndoSnapshot,
  noteArchiveMerged,
  offerArchiveUndo,
  onArchiveUndoExpire,
  paintArchive,
  resetArchiveUndo,
  shownArchived,
  subscribeArchiveUndo,
  undoArchive,
  withArchivePaint,
} from "./archiveUndo";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
  resetArchiveUndo();
});

afterEach(() => {
  resetArchiveUndo();
  vi.useRealTimers();
});

it("holds one archive batch for 10 seconds", () => {
  const start = Date.now();
  offerArchiveUndo([{ id: "a", index: 2 }]);
  const snap = archiveUndoSnapshot();
  expect(snap?.rows).toEqual([{ id: "a", index: 2 }]);
  expect(snap?.endsAt).toBe(start + ARCHIVE_UNDO_MS);
  expect(snap?.merged).toBe(false);
  expect(ARCHIVE_UNDO_MS).toBe(10_000);
});

it("joins a second archive and restarts the time", () => {
  offerArchiveUndo([{ id: "a", index: 1, deferFolder: true }]);
  vi.advanceTimersByTime(4_000);
  offerArchiveUndo([{ id: "b", index: 0 }]);
  const snap = archiveUndoSnapshot();
  expect(snap?.rows.map((row) => row.id)).toEqual(["a", "b"]);
  expect(snap?.rows[0].deferFolder).toBe(true);
  expect(snap?.endsAt).toBe(Date.now() + ARCHIVE_UNDO_MS);
  vi.advanceTimersByTime(ARCHIVE_UNDO_MS - 1);
  expect(archiveUndoSnapshot()?.rows.map((row) => row.id)).toEqual(["a", "b"]);
  vi.advanceTimersByTime(1);
  expect(archiveUndoSnapshot()).toBeNull();
});

it("keeps earlier details when a later offer leaves them out", () => {
  offerArchiveUndo([{ id: "a", index: 3, deferFolder: true, merged: true }]);
  offerArchiveUndo([{ id: "a", index: 3 }]);
  const row = archiveUndoSnapshot()?.rows[0];
  expect(row?.deferFolder).toBe(true);
  expect(row?.merged).toBe(true);
  expect(archiveUndoSnapshot()?.merged).toBe(true);
});

it("undo restores every row and empties the store", async () => {
  offerArchiveUndo([{ id: "a", index: 1 }, { id: "b", index: 0 }]);
  const seen: string[] = [];
  const failed = await undoArchive(async (row) => {
    seen.push(row.id);
    return true;
  });
  expect(failed).toEqual([]);
  expect(seen).toEqual(["a", "b"]);
  expect(archiveUndoSnapshot()).toBeNull();
});

it("offers nothing after 10 seconds", () => {
  const expired: string[][] = [];
  onArchiveUndoExpire((rows) => {
    expired.push(rows.map((row) => row.id));
  });
  offerArchiveUndo([{ id: "a", index: 0 }]);
  vi.advanceTimersByTime(ARCHIVE_UNDO_MS - 1);
  expect(archiveUndoSnapshot()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(archiveUndoSnapshot()).toBeNull();
  expect(expired).toEqual([["a"]]);
});

it("keeps a failed restore offered and does not remove its folder", async () => {
  const expired: boolean[] = [];
  onArchiveUndoExpire((rows) => {
    expired.push(rows.some((row) => row.deferFolder === true));
  });
  offerArchiveUndo([
    { id: "a", index: 1, deferFolder: true },
    { id: "b", index: 0, deferFolder: true },
  ]);
  const failed = await undoArchive(async (row) => row.id !== "b");
  expect(failed.map((row) => row.id)).toEqual(["b"]);
  const snap = archiveUndoSnapshot();
  expect(snap?.rows.map((row) => row.id)).toEqual(["b"]);
  expect(snap?.rows[0].deferFolder).toBe(false);
  vi.advanceTimersByTime(ARCHIVE_UNDO_MS - 1);
  expect(archiveUndoSnapshot()?.rows.map((row) => row.id)).toEqual(["b"]);
  vi.advanceTimersByTime(1);
  expect(expired).toEqual([false]);
});

it("restarts the wait before a folder is removed", () => {
  const expired: string[][] = [];
  onArchiveUndoExpire((rows) => {
    expired.push(rows.map((row) => row.id));
  });
  offerArchiveUndo([{ id: "a", index: 0, deferFolder: true }]);
  vi.advanceTimersByTime(9_000);
  offerArchiveUndo([{ id: "b", index: 1, deferFolder: true }]);
  vi.advanceTimersByTime(9_000);
  expect(expired).toEqual([]);
  expect(archiveUndoSnapshot()).not.toBeNull();
  vi.advanceTimersByTime(1_000);
  expect(expired).toEqual([["a", "b"]]);
});

it("remembers a merge noted before the archive is offered", () => {
  noteArchiveMerged("a");
  offerArchiveUndo([{ id: "a", index: 2 }]);
  expect(archiveUndoSnapshot()?.merged).toBe(true);
  expect(archiveUndoSnapshot()?.rows[0].merged).toBe(true);
});

it("paints the list before the write and leaves an unpainted list alone", () => {
  const sessions = [{ id: "a", archived: false }, { id: "b", archived: true }];
  expect(withArchivePaint(sessions)).toBe(sessions);
  paintArchive(["a"], true);
  expect(shownArchived("a", false)).toBe(true);
  expect(withArchivePaint(sessions).map((row) => row.archived)).toEqual([true, true]);
  paintArchive(["a"], false);
  expect(shownArchived("a", true)).toBe(false);
  expect(withArchivePaint(sessions)).toBe(sessions);
});

it("tells listeners when the batch changes", () => {
  let calls = 0;
  const stop = subscribeArchiveUndo(() => {
    calls += 1;
  });
  offerArchiveUndo([{ id: "a", index: 0 }]);
  expect(calls).toBe(1);
  stop();
  offerArchiveUndo([{ id: "b", index: 1 }]);
  expect(calls).toBe(1);
});

it("stops painting over the saved value once the paint is old", () => {
  const sessions = [{ id: "a", archived: false }];
  paintArchive(["a"], true);
  vi.advanceTimersByTime(19_000);
  expect(shownArchived("a", false)).toBe(true);
  vi.advanceTimersByTime(2_000);
  // Another window unarchived the chat long after: the saved value wins.
  expect(shownArchived("a", false)).toBe(false);
  expect(withArchivePaint(sessions)).toBe(sessions);
});
