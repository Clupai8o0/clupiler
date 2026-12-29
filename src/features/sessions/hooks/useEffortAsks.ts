import { useEffect, useRef } from "react";
import type { QueuedMessage, Session } from "../model/session";
import { BUSY_PHASES, type RuntimeSnapshot } from "../runtime/runtimeTypes";
import {
  effortAfterTurn,
  emitEffortChange,
  resumeIntentFor,
  resumeMessage,
  resumeText,
  type EffortChange,
} from "../model/effortAsk";

/**
 * Slot 11a: when a turn ends, the reply's `Effort:` line switches the
 * session's effort for the next message. A reply that stopped on its line to
 * ask for more is sent on at the new level. A running turn is never stopped.
 */

export type EffortAskState = {
  /** Sessions busy at the last look. */
  wasBusy: Set<string>;
  /** Sessions the user stopped since their turn started. */
  stopped: Set<string>;
  /** Turns already read, so a busy flip without a new turn (compaction) replays nothing. */
  seen: Map<string, string>;
  /** Send-ons waiting for the new level to be in the session. */
  resumes: Map<string, { settingId: string; value: string }>;
};

export function newEffortAskState(): EffortAskState {
  return {
    wasBusy: new Set(),
    stopped: new Set(),
    seen: new Map(),
    resumes: new Map(),
  };
}

/** The last non-draft user block and the last block: what this turn is. */
function turnKey(session: Session): string {
  let user = "";
  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const block = session.blocks[i];
    if (block.role === "user" && !block.draft) {
      user = block.id;
      break;
    }
  }
  return `${user}:${session.blocks[session.blocks.length - 1]?.id ?? ""}`;
}

export type EffortStep =
  | { kind: "change"; sessionId: string; change: EffortChange }
  | { kind: "send"; sessionId: string; text: string; intent?: "plan" | "orchestrate" }
  /** Goes to the front of the queue: the stopped task is finished first. */
  | { kind: "queue"; sessionId: string; message: QueuedMessage };

export type BeforeQueueDrain = {
  change: EffortChange | null;
  /** Sends the stopped turn on; it goes ahead of what the user queued. */
  resume: QueuedMessage | null;
};

/** The runtime can start a queued turn before React sees the idle snapshot. */
export function effortBeforeQueueDrain(
  projected: Session,
  snapshot: RuntimeSnapshot,
  previous: RuntimeSnapshot | undefined,
): BeforeQueueDrain | null {
  if (
    projected.busy ||
    // A steer still on its way can miss the turn and start by itself.
    !(projected.queuedMessages?.length || snapshot.steeringIds.length) ||
    !previous ||
    !BUSY_PHASES.has(previous.phase)
  ) {
    return null;
  }
  const { change, resume } = effortAfterTurn(projected, {
    stopped: snapshot.lastEnding?.status !== "completed",
  });
  return {
    change,
    resume: resume ? resumeMessage(projected, resume) : null,
  };
}

/**
 * What to do after this sessions update. Updates `state`. `failed` says that a
 * session's last turn failed or was cut off, so it is not sent on.
 */
export function effortSteps(
  sessions: readonly Session[],
  state: EffortAskState,
  failed: (session: Session) => boolean = () => false,
): EffortStep[] {
  const steps: EffortStep[] = [];
  const busyNow = new Set<string>();
  for (const session of sessions) {
    if (session.busy) {
      busyNow.add(session.id);
      // The user got there first: theirs is the turn.
      state.resumes.delete(session.id);
      continue;
    }
    const pending = state.resumes.get(session.id);
    if (pending !== undefined) {
      if (session.modelSettings[pending.settingId] === pending.value) {
        state.resumes.delete(session.id);
        steps.push({
          kind: "send",
          sessionId: session.id,
          text: resumeText(pending.value),
          intent: resumeIntentFor(session),
        });
      }
      continue;
    }
    if (!state.wasBusy.has(session.id)) {
      continue;
    }
    const key = turnKey(session);
    const stopped = state.stopped.delete(session.id);
    if (state.seen.get(session.id) === key) {
      continue;
    }
    state.seen.set(session.id, key);
    const { change, resume } = effortAfterTurn(session, {
      stopped: stopped || failed(session),
    });
    if (change) {
      steps.push({ kind: "change", sessionId: session.id, change });
    }
    if (resume) {
      // A paused queue starts nothing by itself, so there it is sent directly.
      if (session.queuedMessages?.length && session.queueStatus !== "paused") {
        steps.push({
          kind: "queue",
          sessionId: session.id,
          message: resumeMessage(session, resume),
        });
      } else if (change) {
        // Sent once the new level is in the session, so it runs at it.
        state.resumes.set(session.id, {
          settingId: change.settingId,
          value: change.value,
        });
      } else {
        steps.push({
          kind: "send",
          sessionId: session.id,
          text: resumeText(resume),
          intent: resumeIntentFor(session),
        });
      }
    }
  }
  state.wasBusy = busyNow;
  return steps;
}

export function useEffortAsks(
  sessions: readonly Session[],
  apply: (sessionId: string, change: EffortChange) => void,
  send: (
    sessionId: string,
    text: string,
    intent?: "plan" | "orchestrate",
  ) => void,
  queueFirst: (sessionId: string, message: QueuedMessage) => void,
  failed: (session: Session) => boolean,
): { noteStop: (sessionId: string) => void } {
  const state = useRef<EffortAskState | null>(null);
  state.current ??= newEffortAskState();
  const handlers = useRef({ apply, send, queueFirst, failed });
  handlers.current = { apply, send, queueFirst, failed };

  useEffect(() => {
    const steps = effortSteps(
      sessions,
      state.current!,
      handlers.current.failed,
    );
    for (const step of steps) {
      if (step.kind === "change") {
        console.info(
          `[effort] ${step.sessionId}: ${step.change.direction} to ${step.change.value} (model asked)`,
        );
        handlers.current.apply(step.sessionId, step.change);
        emitEffortChange(step.sessionId, step.change);
      } else if (step.kind === "queue") {
        console.info(
          `[effort] ${step.sessionId}: sending on before the queue (${step.message.text})`,
        );
        handlers.current.queueFirst(step.sessionId, step.message);
      } else {
        console.info(`[effort] ${step.sessionId}: sending on (${step.text})`);
        handlers.current.send(step.sessionId, step.text, step.intent);
      }
    }
  }, [sessions]);

  const noteStop = useRef((sessionId: string) => {
    state.current!.stopped.add(sessionId);
  }).current;
  return { noteStop };
}
