// Slot 3 contract: per-turn snapshots, turn diffs and code rewind.
// Backed by `src-tauri/src/checkpoint/history.rs` and `checkpoint/rewind.rs`.
import { invoke } from "@tauri-apps/api/core";
import { breakerNote } from "../../machineHealth/model/breakerMessage";
import {
  flushSessionCheckpoint,
  notifyReviewChanged,
  type CheckpointFileDiff,
  type CheckpointStatus,
} from "./checkpoint";
import type { Block, CodeRewind, PendingRewindNote, Session } from "./session";

export type TurnSummary = {
  turnId: string;
  /** Unix ms. Missing on turns recorded before slot 3. */
  startedAt: number | null;
  finishedAt: number | null;
  /** Repository root the turn ran in. */
  cwd: string;
  /** HEAD commit when the turn started. */
  head: string | null;
  files: number;
  additions: number;
  deletions: number;
  error: string | null;
  /** The turn is still running (no after snapshot yet). */
  active: boolean;
  /** A before snapshot exists, so the code can be rewound to it. */
  rewindable: boolean;
};

export type RewindEntry = {
  undoId: string;
  turnId: string;
  createdAt: number;
  files: number;
};

export type RewindResult = {
  /** Pass to `undoRewind` to restore the files this rewind changed. */
  undoId: string;
  /** Relative paths written or removed. */
  files: string[];
  headMoved: boolean;
};

/** Every recorded turn of a chat, oldest first. */
export function listSessionTurns(sessionId: string): Promise<TurnSummary[]> {
  return invoke<TurnSummary[]>("session_checkpoint_turns", { sessionId });
}

/** Undoable rewinds in the chat's current folder, newest first. */
export function listRewinds(
  sessionId: string,
  cwd: string,
): Promise<RewindEntry[]> {
  return invoke<RewindEntry[]>("session_checkpoint_rewinds", { sessionId, cwd });
}

/** Every file one turn changed (before → after), shell edits included. */
export function turnDiff(
  sessionId: string,
  turnId: string,
): Promise<CheckpointStatus> {
  return invoke<CheckpointStatus>("session_checkpoint_turn_diff", {
    sessionId,
    turnId,
  });
}

export function turnFileDiff(
  sessionId: string,
  turnId: string,
  relative: string,
): Promise<CheckpointFileDiff> {
  return invoke<CheckpointFileDiff>("session_checkpoint_turn_file_diff", {
    sessionId,
    turnId,
    relative,
  });
}

/**
 * Put the files back to how they were just before `turnId` ran.
 * `moveHead` also resets the branch to that turn's HEAD; pass it only for the
 * chat's own `mc/` worktree (Rust ignores it elsewhere).
 */
export async function rewindSessionCode(
  sessionId: string,
  cwd: string,
  turnId: string,
  moveHead: boolean,
): Promise<RewindResult> {
  await flushSessionCheckpoint(sessionId);
  const result = await invoke<RewindResult>("session_checkpoint_rewind", {
    sessionId,
    cwd,
    turnId,
    moveHead,
  });
  notifyReviewChanged(sessionId);
  return result;
}

export async function undoRewind(
  sessionId: string,
  cwd: string,
  undoId: string,
): Promise<RewindResult> {
  await flushSessionCheckpoint(sessionId);
  try {
    return await invoke<RewindResult>("session_checkpoint_rewind_undo", {
      sessionId,
      cwd,
      undoId,
    });
  } finally {
    notifyReviewChanged(sessionId);
  }
}

/** The note the next send carries after a rewind. */
export function rewindNote(messageNumber: number): string {
  return (
    `[Note from Clupiler: the user rewound the project files to how they were ` +
    `just before their message ${messageNumber}. Changes made after that point ` +
    `are gone from disk. Re-read any file before editing it.]`
  );
}

export function undoRewindNote(messageNumber: number): string {
  return (
    `[Note from Clupiler: the user undid the code rewind to before their message ${messageNumber}. ` +
    "The files that rewind changed are back as they were before it. Re-read any file before editing it.]"
  );
}

/** How the store starts its own refusals of an Undo. */
const UNDO_REFUSAL_START = /^Cannot undo (?:this|the) rewind: /;
const REASON_MAX = 300;

/** The store's reason for refusing an Undo, without its repeated opening. */
export function undoRefusalReason(message: string): string {
  return message.replace(UNDO_REFUSAL_START, "");
}

export function undoRefusedNote(messageNumber: number, reason: string): string {
  return (
    `[Note from Clupiler: the user tried to undo the code rewind to before their message ${messageNumber}, ` +
    `but it was refused: ${undoRefusalReason(reason)} No file was changed.]`
  );
}

type RewindState = Pick<Session, "codeRewind" | "pendingRewindNotes">;

export function pendingRewindNotes(state: RewindState): PendingRewindNote[] {
  if (state.pendingRewindNotes) return state.pendingRewindNotes;
  // Older sessions saved the pending rewind only in the bar.
  const rewind = state.codeRewind;
  if (!rewind || rewind.noteSent) return [];
  const { undoId, messageNumber } = rewind;
  return [{ kind: "rewind", undoId, messageNumber }];
}

export function afterRewind(
  state: RewindState,
  codeRewind: CodeRewind,
): RewindState {
  const { undoId, messageNumber } = codeRewind;
  return {
    codeRewind,
    pendingRewindNotes: [
      ...pendingRewindNotes(state),
      { kind: "rewind", undoId, messageNumber },
    ],
  };
}

export function afterUndo(
  state: RewindState,
  undoId: string,
  messageNumber: number | undefined,
): RewindState {
  const pending = pendingRewindNotes(state);
  const unsent = pending.find(
    (note) => note.kind === "rewind" && note.undoId === undoId,
  );
  // The undo went through, so an earlier refusal of it is no longer news.
  const notes = pending.filter(
    (note) =>
      note !== unsent && (note.kind !== "refused" || note.undoId !== undoId),
  );
  // Only tell the agent about an undo if it heard of this rewind, or may have.
  if ((!unsent || unsent.maybeHeard) && messageNumber !== undefined) {
    notes.push({ kind: "undo", undoId, messageNumber });
  }
  return {
    codeRewind:
      state.codeRewind?.undoId === undoId ? undefined : state.codeRewind,
    pendingRewindNotes: notes.length ? notes : undefined,
  };
}

/**
 * A send that failed may never have reached the agent: its notes go out again
 * with the next message, marked as possibly read already.
 */
export function keepRewindNotes(
  state: RewindState,
  sent: PendingRewindNote[],
): PendingRewindNote[] | undefined {
  const pending = pendingRewindNotes(state);
  const again = sent
    .filter(
      (note) =>
        !pending.some(
          (other) => note.kind === "memory"
            ? other.kind === "memory"
            : other.kind === note.kind && other.undoId === note.undoId,
        ),
    )
    .map((note): PendingRewindNote => ({ ...note, maybeHeard: true }));
  const notes = [...again, ...pending];
  return notes.length ? notes : undefined;
}

/** An Undo the store refused: the agent's next message says it was tried. */
export function afterUndoRefused(
  state: RewindState,
  undoId: string,
  messageNumber: number | undefined,
  reason: string,
): RewindState {
  if (messageNumber === undefined) return state;
  const notes = pendingRewindNotes(state).filter(
    (note) => note.kind !== "refused" || note.undoId !== undoId,
  );
  notes.push({
    kind: "refused",
    undoId,
    messageNumber,
    reason: undoRefusalReason(reason)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, REASON_MAX),
  });
  return { codeRewind: state.codeRewind, pendingRewindNotes: notes };
}

export function takeRewindNotes(state: RewindState, text: string): string {
  const notes = pendingRewindNotes(state).map((note) => {
    if (note.kind === "memory") {
      return `[Note from Clupiler: ${breakerNote(note)}]`;
    }
    const { kind, messageNumber, reason } = note;
    return kind === "rewind"
      ? rewindNote(messageNumber)
      : kind === "undo"
        ? undoRewindNote(messageNumber)
        : undoRefusedNote(messageNumber, reason ?? "no reason was given.");
  });
  return [...notes, text].join("\n\n");
}

/**
 * Tag the user message that started this turn: the latest visible user message
 * without a turn id. Messages that joined a running turn (`sentAt`) are skipped.
 */
export function withCheckpointTurnId<
  S extends { blocks: readonly Block[] },
>(session: S, turnId: string): S {
  for (let index = session.blocks.length - 1; index >= 0; index -= 1) {
    const block = session.blocks[index];
    if (block.role !== "user" || block.internal || block.sentAt) continue;
    if (block.checkpointTurnId) return session;
    const blocks = session.blocks.slice();
    blocks[index] = { ...block, checkpointTurnId: turnId };
    return { ...session, blocks };
  }
  return session;
}

/** 1-based number of a user message among the chat's visible user messages. */
export function userMessageNumber(
  blocks: readonly Block[],
  blockId: string,
): number | undefined {
  let number = 0;
  for (const block of blocks) {
    if (block.role !== "user" || block.internal) continue;
    number += 1;
    if (block.id === blockId) return number;
  }
  return undefined;
}
