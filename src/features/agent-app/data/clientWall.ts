import { invoke } from "@tauri-apps/api/core";
import type { ProjectWall } from "../../../integrations/harness/core/projectWall";
import { CLIENT_HARNESSES, clientHarnessError } from "../../orchestration/model/modelRoles";
import {
  operatorProjectClient,
  operatorWorkspaceClient,
  type OperatorPolicy,
} from "../model/operatorPolicy";
import { loadOperatorPolicy } from "./operatorPolicyStore";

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
