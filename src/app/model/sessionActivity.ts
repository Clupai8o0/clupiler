import type { NeedsKind } from "../../features/needsYou/model/needsYou";
import { sessionWorking } from "../../features/sessions/model/modelRuns";
import type { HarnessId, Session } from "../../features/sessions/model/session";

/** An attached chat has the freshest state. Detached model runs still count. */
export function activitySnapshot(attached: readonly Session[], detached: Iterable<Session>) {
  const ids = new Set(attached.map((session) => session.id));
  return [...attached, ...Array.from(detached).filter((session) => !ids.has(session.id))];
}

/** A worker also lights up its lead. Reply counts still follow individual turns. */
export function sessionActivity(sessions: readonly Session[], now: number) {
  const workingIds = new Set<string>();
  const turnIds = new Set<string>();
  const projectPaths: string[] = [];
  for (const session of sessions) {
    if (!sessionWorking(session, now)) continue;
    workingIds.add(session.id);
    if (session.orchestrationLeadId) workingIds.add(session.orchestrationLeadId);
    if (session.busy) {
      turnIds.add(session.id);
      if (session.orchestrationLeadId) turnIds.add(session.orchestrationLeadId);
    }
    if (!session.ephemeral && session.cwd) projectPaths.push(session.cwd);
  }
  return { workingIds, turnIds, projectPaths };
}

/** Preserve focused-pane order and let needs-you marks take priority.
 * `engine` answers for chats the engine runs, whose copy here can be behind. */
export function workingHarnesses(
  ordered: readonly Session[],
  needs: ReadonlyMap<string, NeedsKind>,
  now: number,
  engine?: ReadonlyMap<string, boolean>,
): HarnessId[] {
  const harnesses = new Set<HarnessId>();
  for (const session of ordered) {
    if (!needs.has(session.id) && (engine?.get(session.id) ?? sessionWorking(session, now))) {
      harnesses.add(session.harness);
    }
  }
  return [...harnesses];
}
