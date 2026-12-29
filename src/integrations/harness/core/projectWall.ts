import type { HarnessId } from "../../../features/sessions/model/session";

/**
 * Which agents may see a project's work. The registry asks before anything
 * leaves for an agent, so no caller can forget to. App.tsx registers the wall;
 * the engine has its own in `host/orchestration.ts`.
 */
export type ProjectWall = {
  /** Rejects when `harness` may not work in `cwd`. Reads the policy file as it is now. */
  check: (harness: HarnessId, cwd: string, sessionId?: string) => Promise<void>;
  /** Whether `harness` is kept out of any project at all. */
  limits: (harness: HarnessId) => boolean;
  /** The same answer from the policy in memory, for defaults. False until it has loaded. */
  blocks: (harness: HarnessId, cwd: string) => boolean;
};

let wall: ProjectWall | null = null;

export function registerProjectWall(next: ProjectWall): () => void
{
  wall = next;
  return () => {
    if (wall === next) {
      wall = null;
    }
  };
}

export async function checkProjectWall(harness: HarnessId, cwd: string, sessionId?: string): Promise<void>
{
  await wall?.check(harness, cwd, sessionId);
}

export function projectWallLimits(harness: HarnessId): boolean
{
  return wall?.limits(harness) ?? false;
}

export function projectWallBlocks(harness: HarnessId, cwd: string | undefined): boolean
{
  return !!cwd && (wall?.blocks(harness, cwd) ?? false);
}
