import type { HarnessId, Session } from "../../../features/sessions/model/session";
import { chosenModelId } from "../../../features/sessions/model/models";
import { isHarnessAvailable } from "./availability";
import { projectWallBlocks } from "./projectWall";
import type { PrContent } from "../../../features/source-control/model/gitText";
import {
  generateHarnessCommitMessage,
  generateHarnessPrContent,
  warmupHarnessText,
} from "./registry";

const TEXT_HARNESSES: HarnessId[] = [
  "claude",
  "cursor",
  "codex",
  "grok",
  "opencode",
];

/** Pick the harness used for titles, commit messages, and PR text in `cwd`. */
export function pickTextHarness(preferred?: HarnessId, cwd?: string): HarnessId {
  const ordered =
    preferred && TEXT_HARNESSES.includes(preferred)
      ? [preferred, ...TEXT_HARNESSES.filter((id) => id !== preferred)]
      : TEXT_HARNESSES;
  for (const id of ordered) {
    if (isHarnessAvailable(id) && !projectWallBlocks(id, cwd)) return id;
  }
  return preferred && TEXT_HARNESSES.includes(preferred) ? preferred : "cursor";
}

/**
 * The chat's model, for text written on its behalf. Only when the user sent a
 * message with it: a new chat, or one whose model has gone from the list, can show a
 * model the user never picked. `project` is the folder whose settings decide
 * otherwise; the text itself may be for a worktree, which has none of its own.
 */
export function chatTextModel(
  session?: Pick<Session, "harness" | "model" | "blocks">,
  project?: string,
): string | undefined {
  // Only OpenCode is told which model to write with.
  if (
    session?.harness === "opencode" &&
    session.blocks.some((block) =>
      block.role === "user" && !block.internal && !block.monoSessionCompletion && block.turnModel?.id === session.model)
  ) {
    return session.model;
  }
  return project ? projectTextModel(session?.harness, project) : undefined;
}

/** The model picked for text in `project`, whose agent there is `preferred`. */
export function projectTextModel(preferred: HarnessId | undefined, project: string): string | undefined {
  return pickTextHarness(preferred, project) === "opencode" ? chosenModelId("opencode", project) : undefined;
}

export function warmupText(cwd: string, preferred?: HarnessId): Promise<void> {
  return warmupHarnessText(pickTextHarness(preferred, cwd), cwd);
}

export function generateCommitMessage(
  cwd: string,
  preferred?: HarnessId,
  signal?: AbortSignal,
  paths?: readonly string[],
  model?: string,
): Promise<string> {
  return generateHarnessCommitMessage(pickTextHarness(preferred, cwd), cwd, signal, paths, model);
}

export function generatePrContent(
  cwd: string,
  preferred?: HarnessId,
  model?: string,
): Promise<(PrContent & { base: string; head: string }) | null> {
  return generateHarnessPrContent(pickTextHarness(preferred, cwd), cwd, model);
}
