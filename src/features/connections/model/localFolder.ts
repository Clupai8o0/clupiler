// Imported by the tab and project models, so this file must stay light: the
// session list and its colors depend on those models.
import { loadRecents, sameProjectPath } from "../../projects/model/recents";
import { parseRemotePath, remoteProjectKey } from "./remoteProjects";

const ENVIRONMENT_KEY = "monocode.local-engine-environment.v1";

function savedEnvironment(): string | undefined {
  try {
    return localStorage.getItem(ENVIRONMENT_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Saved, so a chat restored at launch is matched before the engine answers. */
let localEnvironment = savedEnvironment();

/** The rail's own path for an engine folder, by `remote://` key. It differs
 * from the engine's path when the folder was opened through a symlink. */
export const railFolders = new Map<string, string>();

let folderRevision = 0;
const folderListeners = new Set<() => void>();

/** Records the rail's path for an engine folder; `undefined` forgets it. */
export function setRailFolder(key: string, path: string | undefined): void {
  if (railFolders.get(key) === path) return;
  if (path === undefined) railFolders.delete(key);
  else railFolders.set(key, path);
  folderRevision += 1;
  for (const listener of folderListeners) listener();
}

/** Changes when `localFolderFor` may answer differently for an open chat. */
export const railFolderRevision = (): number => folderRevision;

export function onRailFoldersChange(listener: () => void): () => void {
  folderListeners.add(listener);
  return () => folderListeners.delete(listener);
}

/** Records which environment is this computer's own engine. */
export function setLocalEngineEnvironment(environmentId: string | undefined): void {
  if (localEnvironment === environmentId) return;
  localEnvironment = environmentId;
  try {
    if (environmentId) localStorage.setItem(ENVIRONMENT_KEY, environmentId);
    else localStorage.removeItem(ENVIRONMENT_KEY);
  } catch {
    // Without storage, the engine's answer sets it again at each launch.
  }
}

/** True for the environment of this computer's own engine. */
export function isLocalEngineEnvironment(environmentId: string): boolean {
  return !!localEnvironment && environmentId === localEnvironment;
}

/** A `remote://<local engine>/<folder>` path is the folder on this computer:
 * views keyed by project (the sidebar) show the local folder for it. */
export function localFolderFor(path: string): string {
  const parsed = localEnvironment ? parseRemotePath(path) : undefined;
  if (!parsed || parsed.environmentId !== localEnvironment) return path;
  const known = railFolders.get(remoteProjectKey(parsed.environmentId, parsed.hostPath));
  // A folder taken off the rail since the last merge no longer counts.
  return known && loadRecents().some((recent) => sameProjectPath(recent.path, known))
    ? known
    : parsed.hostPath;
}
