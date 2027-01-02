import { useEffect, useState, useSyncExternalStore } from "react";
import { peekSession, type SessionSummary } from "../../sessions/data/sessionStore";
import { hasFolder } from "../model/folderCleanup";
import { restoreCleanupRows } from "../model/cleanupRows";
import {
  archiveSelected,
  type ArchiveMode,
} from "../model/archiveRefusals";
import {
  archiveUndoMessage,
  archiveUndoSnapshot,
  archiveUndoVersion,
  noteArchivePlace,
  offerArchiveUndo,
  paintArchive,
  setArchiveRestorer,
  shownArchived,
  subscribeArchiveUndo,
  undoArchive,
} from "../model/archiveUndo";
import {
  cachedCloseState,
  closeEntry,
  closeStatesVersion,
  requestCloseState,
  subscribeCloseStates,
} from "../model/closeState";
import { queuedNow, settledChats, snoozedNow } from "../model/settled";
import { ArchiveUndoToast } from "./ArchiveUndoToast";
import { SettledSection } from "./SettledSection";

type Props = {
  sessions: readonly SessionSummary[];
  busyIds: ReadonlySet<string>;
  waitingIds?: ReadonlySet<string>;
  needs?: { has(id: string): boolean } | null;
  onArchive?: (
    id: string,
    archived: boolean,
    mode?: ArchiveMode,
  ) => Promise<boolean> | boolean | void;
  onOpen?: (id: string) => void;
};

function snoozedUntil(session: SessionSummary): boolean {
  const until = (session as SessionSummary & { snoozedUntil?: number }).snoozedUntil;
  return typeof until === "number" && until > Date.now();
}

/**
 * Settled chats and the one archive Undo. Paint the list first, then write,
 * so Settle and Undo show before the save comes back.
 */
export function SidebarSettle({
  sessions,
  busyIds,
  waitingIds,
  needs,
  onArchive,
  onOpen,
}: Props) {
  useSyncExternalStore(subscribeCloseStates, closeStatesVersion);
  useSyncExternalStore(subscribeArchiveUndo, archiveUndoVersion);
  const [open, setOpen] = useState(false);
  const [reasons, setReasons] = useState<Readonly<Record<string, string>>>({});

  for (let index = 0; index < sessions.length; index++) {
    noteArchivePlace(sessions[index].id, index);
  }

  useEffect(() => {
    for (const session of sessions) {
      if (closeEntry(session.id)?.at === session.updatedAt) {
        continue;
      }
      requestCloseState(session.id, session.updatedAt);
    }
  }, [sessions]);

  useEffect(() => setArchiveRestorer(async (row) => {
    if (row.disk) {
      return true;
    }
    const done = await onArchive?.(row.id, false);
    if (done !== false && row.summary) {
      restoreCleanupRows([{ ...row.summary, archived: false }]);
    }
    return done !== false;
  }), [onArchive]);

  const rows = settledChats(sessions.map((session) => ({
    ...session,
    archived: shownArchived(session.id, session.archived),
    working: busyIds.has(session.id) || !!waitingIds?.has(session.id),
    queued: queuedNow(session.id),
    needsYou: !!needs?.has(session.id),
    snoozed: snoozedNow(session.id) || snoozedUntil(session),
    close: cachedCloseState(session.id, session.updatedAt),
  })));

  const settle = (ids: readonly string[]) => {
    if (!ids.length || !onArchive) {
      return;
    }
    paintArchive(ids, true);
    const byId = new Map(sessions.map((session) => [session.id, session]));
    void (async () => {
      const result = await archiveSelected(ids, async (id) => {
        const saved = await peekSession(id);
        const done = await onArchive(id, true, { quiet: true, saved });
        return done !== false;
      });
      const failed = ids.filter((id) => !result.archived.includes(id));
      if (failed.length) {
        paintArchive(failed, false);
        setReasons(result.reasons);
      }
      if (!result.archived.length) {
        return;
      }
      offerArchiveUndo(result.archived.map((id) => {
        const session = byId.get(id);
        return {
          id,
          index: sessions.findIndex((entry) => entry.id === id),
          summary: session,
          deferFolder: !!session && hasFolder(session),
        };
      }));
    })();
  };

  const undo = () => {
    const snap = archiveUndoSnapshot();
    if (!snap) {
      return;
    }
    paintArchive(snap.rows.filter((row) => !row.disk).map((row) => row.id), false);
    void undoArchive().then((failed) => {
      if (failed.length) {
        paintArchive(failed.map((row) => row.id), true);
      }
    });
  };

  const snap = archiveUndoSnapshot();
  const toast = snap
    ? archiveUndoMessage(snap.rows.length, snap.merged)
    : null;

  return (
    <div className="relative shrink-0">
      <ArchiveUndoToast text={toast} onUndo={undo} />
      <SettledSection
        rows={rows}
        open={open}
        reasons={reasons}
        onToggle={() => setOpen((value) => !value)}
        onOpen={(id) => onOpen?.(id)}
        onSettle={(id) => settle([id])}
        onSettleAll={() => settle(rows.map((row) => row.id))}
      />
    </div>
  );
}
