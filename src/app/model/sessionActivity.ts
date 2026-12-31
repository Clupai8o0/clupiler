import type { NeedsKind } from "../../features/needsYou/model/needsYou";
import {
  sessionActiveWorking,
  sessionWaiting,
  sessionWorking,
} from "../../features/sessions/model/modelRuns";
import type { HarnessId, Session } from "../../features/sessions/model/session";

/** An attached chat has the freshest state. Detached model runs still count. */
export function activitySnapshot(attached: readonly Session[], detached: Iterable<Session>) {
  const ids = new Set(attached.map((session) => session.id));
  return [...attached, ...Array.from(detached).filter((session) => !ids.has(session.id))];
}

/** A worker also lights up its lead. Reply counts still follow individual turns. */
export function sessionActivity(sessions: readonly Session[], now: number) {
  const workingIds = new Set<string>();
  const waitingIds = new Set<string>();
  const activeIds = new Set<string>();
  const turnIds = new Set<string>();
  const projectPaths: string[] = [];
  const activeProjectPaths: string[] = [];
  for (const session of sessions) {
    if (!sessionWorking(session, now)) continue;
    const waiting = sessionWaiting(session, now);
    const kind = waiting ? waitingIds : activeIds;
    for (const id of [session.id, session.orchestrationLeadId]) {
      if (!id) continue;
      workingIds.add(id);
      kind.add(id);
      if (session.busy) turnIds.add(id);
    }
    if (!session.ephemeral && session.cwd) {
      projectPaths.push(session.cwd);
      if (!waiting) activeProjectPaths.push(session.cwd);
    }
  }
  // A lead with one worker busy and another waiting is working.
  for (const id of activeIds) waitingIds.delete(id);
  return { workingIds, waitingIds, turnIds, projectPaths, activeProjectPaths };
}

function sessionWorkingState(
  session: Session,
  now: number,
  engine?: ReadonlyMap<string, boolean>,
): boolean {
  if (engine?.has(session.id)) return !!engine.get(session.id);
  return sessionActiveWorking(session, now);
}

function sessionWaitingState(
  session: Session,
  now: number,
  engine?: ReadonlyMap<string, boolean>,
  engineWaiting?: ReadonlyMap<string, boolean>,
): boolean {
  if (engineWaiting?.has(session.id)) return !!engineWaiting.get(session.id);
  if (engine?.has(session.id)) return false;
  return sessionWaiting(session, now);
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
    if (needs.has(session.id)) continue;
    if (sessionWorkingState(session, now, engine)) harnesses.add(session.harness);
  }
  return [...harnesses];
}

export function waitingHarnesses(
  ordered: readonly Session[],
  needs: ReadonlyMap<string, NeedsKind>,
  working: readonly HarnessId[],
  now: number,
  engine?: ReadonlyMap<string, boolean>,
  engineWaiting?: ReadonlyMap<string, boolean>,
): HarnessId[] {
  const blocked = new Set(working);
  const harnesses = new Set<HarnessId>();
  for (const session of ordered) {
    if (needs.has(session.id)) continue;
    if (
      !sessionWaitingState(session, now, engine, engineWaiting) ||
      blocked.has(session.harness)
    ) {
      continue;
    }
    harnesses.add(session.harness);
  }
  return [...harnesses];
}
