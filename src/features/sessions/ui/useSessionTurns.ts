import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { subscribeReviewChanged } from "../model/checkpoint";
import {
  listRewinds,
  listSessionTurns,
  type RewindEntry,
  type TurnSummary,
} from "../model/turnHistory";
import type { RewindCommitActions } from "./RewindFailure";

/**
 * Slot 3: one chat's recorded turns, shared by every chip and rewind action
 * in that chat. Loaded when the chat opens, when a turn ends and when the
 * chat's review changes; never on a timer.
 */
export type SessionTurnsState = {
  /** Turns by id; null until the first load lands. */
  turns: ReadonlyMap<string, TurnSummary> | null;
  rewinds?: ReadonlyMap<string, RewindEntry>;
  error: string | null;
};

const EMPTY: SessionTurnsState = { turns: null, error: null };

type Entry = {
  cwd: string;
  state: SessionTurnsState;
  listeners: Set<() => void>;
  scheduled: boolean;
  inFlight: boolean;
  /** A load was asked for while one was running; run once more after it. */
  dirty: boolean;
  unsubscribeReview: (() => void) | null;
};

const entries = new Map<string, Map<string, Entry>>();

function entryFor(sessionId: string, cwd: string): Entry {
  let folders = entries.get(sessionId);
  if (!folders) {
    folders = new Map();
    entries.set(sessionId, folders);
  }
  let entry = folders.get(cwd);
  if (!entry) {
    entry = {
      cwd,
      state: EMPTY,
      listeners: new Set(),
      scheduled: false,
      inFlight: false,
      dirty: false,
      unsubscribeReview: null,
    };
    folders.set(cwd, entry);
  }
  return entry;
}

/** Read the target before undo triggers a refresh that removes this entry. */
export function rewindTurnId(sessionId: string, cwd: string, undoId: string) {
  const rewinds = entries.get(sessionId)?.get(cwd)?.state.rewinds;
  for (const rewind of rewinds?.values() ?? []) {
    if (rewind.undoId === undoId) return rewind.turnId;
  }
}

function newestByTurn(rows: RewindEntry[]) {
  const rewinds = new Map<string, RewindEntry>();
  for (const row of rows) {
    // The checkpoint store returns newest first, including its tie-breaks.
    if (!rewinds.has(row.turnId)) rewinds.set(row.turnId, row);
  }
  return rewinds;
}

function publish(entry: Entry, state: SessionTurnsState) {
  entry.state = state;
  for (const listener of [...entry.listeners]) listener();
}

function run(sessionId: string, entry: Entry) {
  entry.inFlight = true;
  void Promise.allSettled([
    listSessionTurns(sessionId),
    entry.cwd ? listRewinds(sessionId, entry.cwd) : [],
  ])
    .then(([turns, rewinds]) => {
      const error = turns.status === "rejected" ? turns.reason : null;
      publish(entry, {
        turns:
          turns.status === "fulfilled"
            ? new Map(turns.value.map((turn) => [turn.turnId, turn]))
            : entry.state.turns,
        rewinds:
          rewinds.status === "fulfilled"
            ? newestByTurn(rewinds.value)
            : entry.state.rewinds,
        error:
          error === null ? null : error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      entry.inFlight = false;
      if (entry.dirty) {
        entry.dirty = false;
        run(sessionId, entry);
      }
    });
}

/**
 * Ask for a fresh load. Requests in the same tick share one load, and a
 * request during a load runs one more after it, so the last state wins.
 */
export function refreshSessionTurns(sessionId: string) {
  if (!sessionId) return;
  for (const entry of entries.get(sessionId)?.values() ?? []) {
    if (entry.listeners.size) schedule(sessionId, entry);
  }
}

function schedule(sessionId: string, entry: Entry) {
  if (entry.scheduled) return;
  entry.scheduled = true;
  queueMicrotask(() => {
    entry.scheduled = false;
    if (entry.inFlight) {
      entry.dirty = true;
      return;
    }
    run(sessionId, entry);
  });
}

function subscribe(
  sessionId: string,
  cwd: string,
  listener: () => void,
): () => void {
  const entry = entryFor(sessionId, cwd);
  const first = entry.listeners.size === 0;
  entry.listeners.add(listener);
  if (first) {
    entry.unsubscribeReview = subscribeReviewChanged((changed) => {
      if (!changed || changed === sessionId) schedule(sessionId, entry);
    });
    // The chat just opened: read its turns once.
    schedule(sessionId, entry);
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.unsubscribeReview?.();
      entry.unsubscribeReview = null;
    }
  };
}

/** Test hook: forget every cached chat. */
export function resetSessionTurnsForTest() {
  for (const folders of entries.values()) {
    for (const entry of folders.values()) entry.unsubscribeReview?.();
  }
  entries.clear();
}

/**
 * The chat's turns. Pass an empty id to opt out (remote chats, Monos).
 * A turn ending (busy → idle) reloads them.
 */
export function useSessionTurns(
  sessionId: string,
  busy: boolean,
  cwd = "",
): SessionTurnsState {
  const subscribeEntry = useCallback(
    (listener: () => void) =>
      sessionId ? subscribe(sessionId, cwd, listener) : () => undefined,
    [sessionId, cwd],
  );
  const snapshot = useCallback(
    () => (sessionId ? entryFor(sessionId, cwd).state : EMPTY),
    [sessionId, cwd],
  );
  const state = useSyncExternalStore(subscribeEntry, snapshot, snapshot);

  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) refreshSessionTurns(sessionId);
    wasBusy.current = busy;
  }, [busy, sessionId]);

  return state;
}

/** What the transcript's chips and rewind actions need from their chat. */
export type TurnTools = RewindCommitActions & {
  sessionId: string;
  busy: boolean;
  turns: ReadonlyMap<string, TurnSummary> | null;
  rewinds?: ReadonlyMap<string, RewindEntry>;
  /** Rewind the code to before this user message. Rejects with a reason. */
  onRewindCode?: (blockId: string) => Promise<void>;
  onUndoRewind?: (undoId: string) => Promise<void>;
};

export const TurnToolsContext = createContext<TurnTools | null>(null);

export function useTurnTools(): TurnTools | null {
  return useContext(TurnToolsContext);
}
