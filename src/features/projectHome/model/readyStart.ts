import { isHarnessAvailable, probeHarnessAvailability } from "../../../integrations/harness/core/availability";
import { refreshHarnessCatalogs } from "../../../integrations/harness/core/registry";
import { pathKey } from "../../../shared/lib/paths";
import { loadProjectAccess } from "../../agent-app/data/operatorPolicyStore";
import { findMono, monoForSession, monoWorksOn } from "../../monos/model/mono";
import { habitRunMono } from "../../monos/model/monoHabits";
import { CLIENT_HARNESSES, clientHarnessNames } from "../../orchestration/model/modelRoles";
import { chosenModelId, supportsExactModel } from "../../sessions/model/models";
import { isProviderHidden } from "../../sessions/model/projectProviders";
import { newChatRuntimeMode, newDefaultSession, newSession } from "../../sessions/model/session";
import { listWorktrees } from "../../source-control/model/worktrees";
import { markReadyStarted, readyItems } from "./readyList";
import type { ReadyItem } from "./types";

/**
 * Slot 13: the window that owns sessions registers how a Ready item is
 * launched (as a background tab), so project home and the chat's Ready card
 * can start picked items without reaching into App.
 */
type Starter = (item: ReadyItem) => Promise<string>;

let starter: Starter | null = null;

/** Items whose launch is under way: not marked started yet, but spoken for. */
const starting = new Set<string>();

/** A running session claims an item itself; false when a start got there first. */
export function takeReadyItem(id: string, sessionId: string, at: number): boolean {
  if (starting.has(id)) return false;
  markReadyStarted(id, sessionId, at);
  return true;
}

export function setReadyStarter(next: Starter | null): void {
  starter = next;
}

/** The session ID a Ready item opens as: the one `sessions.start` would have used. */
export function readySessionId(item: ReadyItem): string {
  return item.id.replace(/^ready-/, "app-");
}

/**
 * Nobody picked a bug report's model: it is what a new chat used when the bug
 * was reported. That one can be gone by now (a rented model that was turned
 * off), so the fix then starts on what a new chat uses today.
 */
async function withModelThatExists(item: ReadyItem): Promise<ReadyItem["launch"]> {
  const { launch } = item;
  if (item.reason !== "bug") {
    return launch;
  }
  if (!isHarnessAvailable(launch.harness)) {
    await probeHarnessAvailability();
  }
  const usable = ({ harness, model }: Pick<ReadyItem["launch"], "harness" | "model">) =>
    isHarnessAvailable(harness) &&
    !isProviderHidden(launch.cwd, harness) &&
    !isProviderHidden(launch.worktreeCwd, harness) &&
    // OpenCode lists models from many companies, so only one the user picked will do.
    (harness !== "opencode" || (!!model && model === chosenModelId(harness, launch.cwd))) &&
    (!model || supportsExactModel(harness, model));
  if (usable(launch)) {
    return launch;
  }
  await refreshHarnessCatalogs([launch.harness]);
  if (usable(launch)) {
    return launch;
  }
  let today = newDefaultSession(launch.cwd);
  if (today.harness === "opencode") {
    const picked = chosenModelId(today.harness, launch.cwd);
    if (!picked) {
      throw new Error("Pick an OpenCode model in a chat, then start this bug again.");
    }
    today = newSession(today.harness, launch.cwd, picked);
  }
  const { harness, model, modelSettings } = today;
  return { ...launch, harness, model, modelSettings };
}

/** A suggestion can outlive the access and provider settings it was made under. */
export async function checkedReadyLaunch(
  item: ReadyItem,
  sourceCwd?: string,
): Promise<ReadyItem["launch"]> {
  const launch = await withModelThatExists(item);
  const { cwd, harness, worktreeCwd } = launch;
  if (
    pathKey(item.project) !== pathKey(cwd) ||
    (launch.sessionPatch?.startedBy && !sourceCwd)
  ) {
    throw new Error("The original project or session is no longer available.");
  }
  // A restored list can be clicked while the first probe still shows every
  // provider as absent. Join that probe before rechecking the launch. Skip it
  // when the provider is already known: a stale probe re-checks every CLI and
  // added up to 2 s to each Start.
  if (!isHarnessAvailable(harness)) {
    await probeHarnessAvailability();
  }
  const access = await loadProjectAccess(cwd, sourceCwd, worktreeCwd);
  if (access.denial) throw new Error(access.denial.message);
  if (!access.operator) throw new Error("Operator is off in this project.");
  if (access.client && !CLIENT_HARNESSES.includes(harness)) {
    throw new Error(`Private projects can only start chats with ${clientHarnessNames("or")}.`);
  }
  if (worktreeCwd && pathKey(worktreeCwd) !== pathKey(cwd)) {
    // Check both ends: an old registration can survive reuse of the directory.
    const { worktrees } = await listWorktrees(cwd);
    const main = worktrees.find((tree) => tree.isMain);
    const chosen = worktrees.find((tree) => pathKey(tree.path) === pathKey(worktreeCwd));
    const unavailable = "The worktree is no longer available in this project.";
    if (!main || !chosen || chosen.missing || chosen.prunable) throw new Error(unavailable);
    const checkout = await listWorktrees(chosen.path);
    if (!checkout.worktrees.some((tree) => tree.isMain && pathKey(tree.path) === pathKey(main.path))) {
      throw new Error(unavailable);
    }
  }
  // Regular sessions set startedBy. A Mono or habit uses the current roster,
  // including when its original chat is no longer open. A bug report carries
  // nothing from its reporter but text, so it starts whoever sent it.
  if (item.reason !== "bug" && !launch.sessionPatch?.startedBy && item.from) {
    const mono = item.fromMonoId
      ? findMono(item.fromMonoId)
      : monoForSession(item.from) ?? findMono(habitRunMono(item.from) ?? "");
    if (!mono || !monoWorksOn(mono, cwd))
      throw new Error("The Mono no longer has access to this project.");
  }
  if (
    !isHarnessAvailable(harness) ||
    isProviderHidden(cwd, harness) ||
    isProviderHidden(worktreeCwd, harness)
  ) {
    throw new Error("This provider is unavailable in this project.");
  }
  // A restored catalog can be only a prefix. Never let launch resolution
  // substitute the default for the model the user accepted.
  if (launch.model && !supportsExactModel(harness, launch.model)) {
    await refreshHarnessCatalogs([harness]);
    if (!supportsExactModel(harness, launch.model)) throw new Error("The suggested model is unavailable.");
  }
  return {
    ...launch,
    reveal: false,
    runtimeMode:
      newChatRuntimeMode(cwd) === "supervised" ? "supervised" : launch.runtimeMode,
  };
}

/**
 * Starts each item in order; one that fails is skipped and reported. Returns
 * the IDs that started.
 */
export async function startReadyItems(
  items: readonly ReadyItem[],
): Promise<{ started: string[]; failed: { id: string; error: string }[] }> {
  const started: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const item of items) {
    // Read again: while earlier ones launch, an item can be taken by a session,
    // removed, or started from the other list that shows it.
    const current = readyItems(item.project).find((row) => row.id === item.id);
    if (!current || current.startedAt || starting.has(item.id)) continue;
    if (!starter) {
      failed.push({ id: item.id, error: "Sessions can't start in this window" });
      continue;
    }
    starting.add(item.id);
    try {
      started.push(await starter(item));
    } catch (error) {
      failed.push({
        id: item.id,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      starting.delete(item.id);
    }
  }
  return { started, failed };
}
