import { DEFAULT_PROVIDER_ACCOUNT_ID } from "../../providers/model/providerAccounts";
import type { Session } from "../../sessions/model/session";
import { isLocalEngineEnvironment } from "./localFolder";
import type { HostSession } from "./protocol";
import { remotePath, type RemoteProject } from "./remoteProjects";

/** Show the host's conversation in the app's ordinary session state while
 * retaining the local tab ID and the project's remote path. */
export function remoteSessionState(
  shell: Session,
  snapshot: HostSession,
  project: RemoteProject,
): Session {
  const host = snapshot.session;
  return {
    ...shell,
    ...host,
    id: shell.id,
    cwd: shell.cwd,
    worktreeCwd: host.cwd === project.cwd
      ? undefined
      : remotePath(project.environmentId, host.cwd),
  };
}

/**
 * What an open tab needs to know about the host's conversation: which agent,
 * model, account and title it has, so the footer reads the right usage meter.
 * The transcript, busy and usage limit stay with the host. Copied here they
 * would ring twice and let this window act on a chat it does not run.
 * Returns the same shell when nothing changed; hosts stream many snapshots.
 */
export function mirrorRemoteIdentity(
  shell: Session,
  snapshot: HostSession,
  project: Pick<RemoteProject, "environmentId">,
): Session {
  const { harness, model, title } = snapshot.session;
  // Another machine has accounts of its own; their ids mean nothing here.
  const providerAccountId = isLocalEngineEnvironment(project.environmentId)
    ? (snapshot.accountId ?? DEFAULT_PROVIDER_ACCOUNT_ID)
    : shell.providerAccountId;
  if (
    shell.harness === harness &&
    shell.model === model &&
    shell.title === title &&
    shell.providerAccountId === providerAccountId
  ) return shell;
  return { ...shell, harness, model, title, providerAccountId };
}
