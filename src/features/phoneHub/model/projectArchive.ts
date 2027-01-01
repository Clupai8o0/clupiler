import { loadArchivedProjects, loadPinnedProjects, loadRecents, sameProjectPath } from "../../projects/model/recents";
import { NO_OWNER_COPY, phoneSnapshot } from "../../mobile/model/phoneChat";
import { isInFlightSession } from "../../sessions/model/inFlight";
import type { Session } from "../../sessions/model/session";
import { runtimeFor } from "../../sessions/runtime/appRuntimes";
import { BUSY_PHASES } from "../../sessions/runtime/runtimeTypes";
import { isFilesystemTab, type FilePaneTab } from "../../workspace/model/layout";

export type ArchiveReceipt = { accepted: boolean; error?: string };

export function runningOnMac(session: Session) {
  const live = runtimeFor(session.id)?.snapshot();
  // After an unanswered Stop the chat looks idle while its process still works.
  return isInFlightSession(session) || session.runtimeBusy ||
    (live && (BUSY_PHASES.has(live.phase) || live.stopUnconfirmed || live.jobs.length > 0));
}

/** Recheck the window's live turns, including ones outside the published chat limit.
 * No await between this check and the normal rail action. */
export function archiveFromPhone(
  path: string,
  sessions: Session[],
  onRemoveProject: (path: string, options: { purgeData: false }) => void,
  closing?: { files: FilePaneTab[]; dirtyFiles: ReadonlySet<string>; reports: ReadonlyMap<string, boolean> },
): ArchiveReceipt {
  const matches = (item: { path: string }) => sameProjectPath(item.path, path);
  if (loadArchivedProjects().some(matches)) return { accepted: true };
  for (const session of sessions) {
    const current = phoneSnapshot(session);
    if (!sameProjectPath((current ?? session).cwd, path)) {
      continue;
    }
    if (!current) {
      return { accepted: false, error: NO_OWNER_COPY };
    }
    if (runningOnMac(current)) {
      return { accepted: false, error: "A chat is still running in this project" };
    }
  }
  if (closing?.files.some(file => isFilesystemTab(file) && (closing.reports.get(file.id) ?? closing.dirtyFiles.has(file.id)))) {
    return { accepted: false, error: "A file in this project has unsaved changes on the Mac" };
  }
  if (closing?.files.some(file => file.terminal && (closing.reports.get(file.id) ?? file.foreground?.trim()))) {
    return { accepted: false, error: "A terminal is still running in this project" };
  }
  onRemoveProject(path, { purgeData: false });
  // recents.ts can swallow a storage error. Only acknowledge a saved archive.
  if (!loadArchivedProjects().some(matches) || loadRecents().some(matches) ||
    loadPinnedProjects().some(pin => sameProjectPath(pin, path))) {
    return { accepted: false, error: "Could not save the archive on the Mac" };
  }
  return { accepted: true };
}
