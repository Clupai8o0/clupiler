import { invoke } from "@tauri-apps/api/core";
import type { ProjectWall } from "../../../integrations/harness/core/projectWall";
import { CLIENT_HARNESSES, clientHarnessError } from "../../orchestration/model/modelRoles";
import {
  operatorProjectClient,
  operatorWorkspaceClient,
  type OperatorPolicy,
} from "../model/operatorPolicy";
import { loadOperatorPolicy, operatorPolicyError } from "./operatorPolicyStore";

/** The project a chat belongs to, and the linked worktree it runs in. */
export type ChatPlace = { cwd: string; worktreeCwd?: string };

export type ClientWallSource = {
  /** The last policy that loaded, for answers that cannot wait. */
  policy: () => OperatorPolicy | null;
  /** The chat with this id, or else one working in `cwd`. */
  place: (cwd: string, sessionId?: string) => ChatPlace | undefined;
};

const canonical = (path: string) => invoke<string>("operator_path_canonical", { path });

/** A client's worktree can sit anywhere, and be opened as a project of its own. */
const worktreeProject = (path: string) => invoke<string | null>("operator_worktree_project", { path });

/** Check a Mono's chat and projects against a single fresh policy for this run. */
export async function clientToday(paths: string[]): Promise<boolean>
{
  const policy = await loadOperatorPolicy({ fresh: true });
  const error = operatorPolicyError();
  if (error) {
    throw new Error(`Could not read Operator policy (${error.path}): ${error.message}`);
  }
  const folders = [...new Set(paths)];
  const projects = await Promise.all(folders.map(worktreeProject));
  const locations = new Set([...folders, ...projects]);
  const lookups = new Map<string, Promise<string>>();
  function resolve(path: string)
  {
    const lookup = lookups.get(path) ?? canonical(path);
    lookups.set(path, lookup);
    return lookup;
  }
  const client = await Promise.all(Array.from(locations, (path) =>
    path ? operatorProjectClient(policy, path, resolve) : false,
  ));
  // operatorProjectClient can fall back to the written path. A habit needs a definite answer.
  await Promise.all(lookups.values());
  return client.includes(true);
}

/** Keeps client projects to the agents allowed there, for every prompt the window sends. */
export function createClientWall(source: ClientWallSource): ProjectWall
{
  return {
    async check(harness, cwd, sessionId) {
      if (CLIENT_HARNESSES.includes(harness)) {
        return;
      }
      const [policy, project] = await Promise.all([loadOperatorPolicy({ fresh: true }), worktreeProject(cwd)]);
      const place = source.place(cwd, sessionId);
      const client = await Promise.all([
        operatorProjectClient(policy, place?.cwd ?? cwd, canonical, place?.worktreeCwd),
        operatorProjectClient(policy, cwd, canonical),
        project ? operatorProjectClient(policy, project, canonical) : false,
      ]);
      if (client.includes(true)) {
        throw new Error(clientHarnessError(harness));
      }
    },
    limits: (harness) => !CLIENT_HARNESSES.includes(harness),
    blocks(harness, cwd) {
      const policy = source.policy();
      return !CLIENT_HARNESSES.includes(harness) && !!policy && operatorWorkspaceClient(policy, cwd);
    },
  };
}
