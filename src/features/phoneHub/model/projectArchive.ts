import { loadArchivedProjects, loadPinnedProjects, loadRecents, sameProjectPath } from "../../projects/model/recents";
import { isInFlightSession } from "../../sessions/model/inFlight";
import type { Session } from "../../sessions/model/session";
import { runtimeFor } from "../../sessions/runtime/appRuntimes";
import { BUSY_PHASES } from "../../sessions/runtime/runtimeTypes";

export type ArchiveReceipt = { accepted: boolean; error?: string };

/** Recheck the window's live turns, including ones outside the published chat limit.
 * No await between this check and the normal rail action. */
export function archiveFromPhone(
  path: string,
  sessions: Session[],
  onRemoveProject: (path: string, options: { purgeData: false }) => void,
): ArchiveReceipt {
  const matches = (item: { path: string }) => sameProjectPath(item.path, path);
  if (loadArchivedProjects().some(matches)) return { accepted: true };
  for (const session of sessions) {
    if (!sameProjectPath(session.cwd, path)) continue;
    const runtime = runtimeFor(session.id);
    if (isInFlightSession(session) || (runtime && BUSY_PHASES.has(runtime.snapshot().phase))) {
      return { accepted: false, error: "A chat is still running in this project" };
    }
  }
  onRemoveProject(path, { purgeData: false });
  // recents.ts can swallow a storage error. Only acknowledge a saved archive.
  if (!loadArchivedProjects().some(matches) || loadRecents().some(matches) ||
    loadPinnedProjects().some(pin => sameProjectPath(pin, path))) {
    return { accepted: false, error: "Could not save the archive on the Mac" };
  }
  return { accepted: true };
}
