import type { QueuedMessage } from "../model/session";
import { moveQueuedMessage, STEER_GRACE_MS, UNCONFIRMED } from "../model/messageQueue";
import { usageLimitFromError } from "../model/usageLimit";
import {
  canSendNow,
  coversNew,
  fromLegacy,
  heldIds as heldIdsOf,
  holdOwner,
  isHeld as heldBy,
  legacyReason,
  prune,
  reduceHolds,
  KEPT_QUIT_HOLD,
  STALE_QUEUE_MS,
  type HoldEvent,
  type QueueHold,
  type QueueHolds,
} from "../model/queueHolds";
import type { HarnessEvent } from "../../../integrations/harness/core/types";
import {
  buildFailure,
  isProviderTurn,
  placeholderRequest,
  stopProviderJob,
  watchProviderSession,
  type LiveTurn,
} from "./providerTurns";
import {
  BUSY_PHASES,
  RUNTIME_LOG_LIMIT,
  STOP_KILL_AFTER_MS,
  TurnNotReadyError,
  GUIDANCE_START_WAIT_MS,
  GuidanceRefused,
  type FollowUpMode,
  type PendingRequest,
  type PersistedRuntime,
  type PortTurnResult,
  type RejectReason,
  type RuntimeCommand,
  type RuntimeDeps,
  type RuntimeReceipt,
  type RuntimeSnapshot,
  type SessionRuntime,
  type TurnSink,
} from "./runtimeTypes";

export { STOP_KILL_AFTER_MS };

type Selection = Pick<RuntimeSnapshot, "queue" | "editingId" | "holds">;

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs an owner hook; a throw is reported, never allowed to strand a change. */
function guarded(what: string, hook: () => void): void {
  try {
    hook();
  } catch (error) {
    console.error(`[runtime] ${what} failed:`, error);
  }
}

/** Own the data as well as its containers; consumers cannot mutate snapshots. */
function immutable<T>(value: T): T {
  const freeze = (item: unknown): void => {
    if (item && typeof item === "object") {
      Object.values(item).forEach(freeze);
      Object.freeze(item);
    }
  };
  const copy = structuredClone(value);
  freeze(copy);
  return copy;
}

function reportKill(error: unknown): void {
  console.error("[runtime] kill after dispose failed:", error);
}

export function createSessionRuntime(deps: RuntimeDeps): SessionRuntime {
  const now = deps.now ?? Date.now;
  const killOnStop = deps.abilities?.stop === "kill";
  const limitFromError = deps.abilities?.limitFromError === true;
  const stopKillAfterMs = killOnStop
    ? STOP_KILL_AFTER_MS
    : deps.abilities?.stopKillAfterMs ?? STOP_KILL_AFTER_MS;
  const customDeadline = stopKillAfterMs !== STOP_KILL_AFTER_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    deps.clearTimer ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const listeners = new Set<(snapshot: RuntimeSnapshot) => void>();
  const notifications: RuntimeSnapshot[] = [];
  let notifying = false;
  const requestHistory = new Map<string, { seq: number; answered: boolean }>();
  // A steer response remains authoritative even after its turn ends. Until all
  // responses arrive, the pump must not let normal follow-ups overtake a miss.
  const steering = new Map<number, { message: QueuedMessage; turn: LiveTurn; startGrace: () => void }>();
  const inFlight = () => [...steering.values()].map(entry => entry.message);
  const frontOrder = new Map<string, number>();
  const pendingOrder = new Map<string, number>();
  let order = 0;
  let flushingSteers = false;
  type PendingGuidance = {
    message: QueuedMessage;
    rank: number;
    done: (error?: unknown) => void;
    timer?: unknown;
  };
  const pendingGuidance: PendingGuidance[] = [];
  const guidedIds = new Set<string>();
  function rejectPendingGuidance(error: unknown): void {
    const waiting = pendingGuidance.splice(0);
    for (const entry of waiting) {
      if (entry.timer !== undefined) clearTimer(entry.timer);
      guidedIds.delete(entry.message.id);
      entry.done(error);
    }
  }
  let disposed = false;
  let disposal: Promise<void> | undefined;
  // Outstanding stop fallbacks, for `stopped()` and handoff eligibility.
  let killing: { promise: Promise<void>; failed: boolean } | undefined;
  // Keep an agent-specific Stop in charge of its deadline even across dispose().
  let pendingStop: LiveTurn | undefined;
  const stopWaiters = new Set<() => void>();
  function clearStop(turn: LiveTurn): void {
    if (turn.timer !== undefined) clearTimer(turn.timer);
    if (pendingStop !== turn) return;
    pendingStop = undefined;
    for (const done of stopWaiters) done();
    stopWaiters.clear();
  }
  // Called once no steer is waiting for its answer.
  let steerWaiters: (() => void)[] = [];
  function steersSettled(): Promise<void> {
    return steering.size === 0
      ? Promise.resolve()
      : new Promise((done) => steerWaiters.push(done));
  }
  let active: LiveTurn | undefined;
  const restoredQueue = deps.restore?.queue ?? [];
  let state: RuntimeSnapshot = immutable({
    sessionId: deps.sessionId,
    revision: 0,
    phase: deps.restore?.phase ?? "idle",
    compacting: false,
    turn: deps.restore?.turn,
    lastEnding: deps.restore?.lastEnding,
    failure: deps.restore?.failure,
    queue: restoredQueue,
    // App holds died with the app: they come back as quit holds. Older saves
    // have only ids (or only the flag, which held the whole queue).
    holds: reduceHolds(
      deps.restore?.holds ??
        fromLegacy(
          deps.restore?.heldIds ??
            (deps.restore?.queuePaused ? restoredQueue.map((m) => m.id) : []),
          deps.restore?.holdReason,
        ),
      { type: "restore" },
    ),
    heldIds: [],
    holdReason: undefined,
    queuePaused: false,
    pendingSteers: [],
    steeringIds: [],
    requests: [],
    jobs: [],
    log: [],
  });
  let seq = state.turn?.seq ?? 0;

  function change(
    patch: Partial<RuntimeSnapshot>,
    reason: string,
    effect?: () => void,
  ): void {
    if (disposed) return;
    const revision = state.revision + 1;
    const entry = {
      at: now(),
      revision,
      from: state.phase,
      to: patch.phase ?? state.phase,
      reason,
    };
    const next = { ...state, ...patch };
    // A selected row still appears in the queue until its acknowledgement.
    // Keep it out of the pump's queue so it has only one delivery owner.
    const sending = new Set([...next.steeringIds, ...next.pendingSteers.map(m => m.id)]);
    const visible = sending.size ? [...next.queue] : undefined;
    if (visible) {
      const previous = patch.visibleQueue ?? state.visibleQueue ?? state.queue;
      const waiting = new Set(next.queue.map(m => m.id));
      let index = 0;
      for (const row of previous) {
        if (sending.has(row.id)) visible.splice(index++, 0, row);
        else if (waiting.has(row.id)) index++;
      }
    }
    next.visibleQueue = visible && visible.length > next.queue.length ? visible : undefined;
    // Hold marks live only as long as their message waits.
    const waiting = [...next.queue, ...next.pendingSteers].map((m) => m.id);
    const holds = prune(next.holds, waiting);
    // In queue order, so a saved hold reads like the queue.
    const held = new Set(heldIdsOf(holds));
    const heldIds = waiting.filter((id) => held.has(id));
    const queueIds = next.queue.map((m) => m.id);
    const owner = holdOwner(holds, queueIds);
    state = immutable({
      ...next,
      stopUnconfirmed: !!killing,
      holds,
      heldIds,
      holdReason: owner ? legacyReason(owner) : undefined,
      queuePaused: owner !== undefined,
      revision,
      log: [...state.log, entry].slice(-RUNTIME_LOG_LIMIT),
    });
    const published = state;
    notifications.push(published);
    const nested = notifying;
    notifying = true;
    try {
      guarded("persist", () => deps.persist?.(persisted(published)));
      guarded("log", () => deps.log?.({ ...entry, sessionId: deps.sessionId }));
      effect?.();
      if (!nested) {
        while (notifications.length && !disposed) {
          const snapshot = notifications.shift()!;
          for (const listener of [...listeners]) {
            if (disposed) break;
            if (listeners.has(listener)) listener(snapshot);
          }
        }
      }
    } finally {
      if (!nested) notifying = false;
    }
  }

  /** Keep selected rows in place and prepend direct steers on quit. */
  function persisted(snapshot: RuntimeSnapshot): PersistedRuntime {
    const {
      sessionId,
      phase,
      turn,
      lastEnding,
      failure,
      holds,
      heldIds,
      holdReason,
    } = snapshot;
    const unconfirmed = [...inFlight(), ...snapshot.pendingSteers].filter(
      (m) => !m.guidance && !guidedIds.has(m.id),
    );
    const ids = new Set(unconfirmed.map((m) => m.id));
    const queue = snapshot.visibleQueue ?? snapshot.queue;
    const visible = new Set(queue.map(m => m.id));
    return structuredClone({
      sessionId,
      phase,
      turn,
      lastEnding,
      failure,
      queue: [
        ...unconfirmed.filter(m => !visible.has(m.id)),
        ...queue,
      ],
      holds: holds.map((hold) => ({ ...hold, ids: [...hold.ids] })),
      heldIds: [...heldIds],
      holdReason,
      queuePaused: snapshot.queuePaused,
      savedAt: now(),
      unconfirmed: [...ids],
    });
  }

  function isHeld(message: QueuedMessage): boolean {
    return heldBy(state.holds, message.id);
  }

  function holdForQueued(
    holds: QueueHolds,
    queueIds: readonly string[],
  ): QueueHold | undefined {
    const owner = holdOwner(holds, queueIds);
    if (!owner) return undefined;
    const waiting = new Set(queueIds);
    if (owner === "user") return holds.find((hold) => hold.owner === "user");
    let latest: QueueHold | undefined;
    for (const hold of holds) {
      if (hold.owner !== owner) continue;
      if (!hold.ids.some((id) => waiting.has(id))) continue;
      if (!latest || hold.seq > latest.seq) latest = hold;
    }
    return latest;
  }

  function report(owned: QueuedMessage, atLimit?: boolean): void {
    const id = owned.id;
    if (
      state.queue.some((m) => m.id === id) ||
      state.pendingSteers.some((m) => m.id === id) ||
      inFlight().some((m) => m.id === id) ||
      state.turn?.request.id === id ||
      state.failure?.request.id === id
    )
      return;
    if (coversNew(state.holds)) {
      change(enqueue(owned), "report queued");
      if (!active) pump();
      return;
    }
    if (state.queue.some((m) => isHeld(m))) {
      const queueIds = state.queue.map((m) => m.id);
      const target = holdForQueued(state.holds, queueIds);
      const queue = [...state.queue, owned];
      const holds = target
        ? holding(state.holds, {
            type: "hold",
            owner: target.owner,
            key: target.key,
            ids: [owned.id],
          })
        : state.holds;
      change({ queue, holds }, "report held with the paused queue");
      return;
    }
    if (active) {
      change(enqueue(owned), "report queued");
      return;
    }
    // A turn here would only hit the limit again, and take the place of the
    // Continue the limit is waiting for. The report goes on with that.
    // The app knows whether the limit still stands (a change of model lifts
    // it with no turn run); with no word from it, the last turn's end decides.
    if (atLimit ?? state.failure?.kind === "limit") {
      change(
        {
          queue: [...state.queue, owned],
          holds: holding(state.holds, {
            type: "hold",
            owner: "failure",
            ids: [owned.id],
          }),
        },
        "report waits for the usage limit",
      );
      return;
    }
    send(owned, "queue");
  }

  function holding(holds: QueueHolds, ...events: HoldEvent[]): QueueHolds {
    return events.reduce(reduceHolds, holds);
  }

  /** A new follow-up goes after every free message and before the held ones
   * behind them, so free messages keep send order and held ones wait. While
   * a user pause or app hold covers new rows, it is held too and goes last. */
  function enqueue(message: QueuedMessage): Partial<RuntimeSnapshot> {
    const queue = [...state.queue];
    if (coversNew(state.holds)) {
      queue.push(message);
      return {
        queue,
        holds: holding(state.holds, { type: "added", id: message.id }),
      };
    }
    let at = queue.length;
    while (at > 0 && isHeld(queue[at - 1])) at--;
    queue.splice(at, 0, message);
    return { queue };
  }

  function live(turn: LiveTurn): boolean {
    return !disposed && active === turn;
  }

  function logOnly(reason: string): void {
    if (disposed) return;
    guarded("log", () =>
      deps.log?.({
        at: now(),
        revision: state.revision,
        from: state.phase,
        to: state.phase,
        reason,
        sessionId: deps.sessionId,
      }),
    );
  }

  function logError(turn: LiveTurn, reason: string): void {
    if (disposed) return;
    if (live(turn)) change({}, reason);
    else logOnly(reason);
  }

  function prepend(messages: readonly QueuedMessage[]): QueuedMessage[] {
    // Place each one after earlier submissions, wherever a move left those.
    // Sorting the whole queue would undo the move.
    const queue = [...state.queue];
    const rank = (message: QueuedMessage) => frontOrder.get(message.id) ?? Infinity;
    for (const message of [...messages].reverse()) {
      let at = queue.length;
      while (at && rank(queue[at - 1]) >= rank(message)) at--;
      queue.splice(at, 0, message);
    }
    return queue;
  }

  /** Starts the first message that is not held, unless it is being edited. */
  function pump(): void {
    if (disposed || active || steering.size || deps.canStart?.() === false) return;
    const head = state.queue.find((m) => !isHeld(m));
    if (!head || head.id === state.editingId) return;
    begin(
      head,
      "queue head",
      state.queue.filter((m) => m !== head),
    );
  }

  function settle(
    turn: LiveTurn,
    result: PortTurnResult,
    reason?: string,
  ): void {
    if (!live(turn) && pendingStop !== turn) return;
    // A blind agent settles its turn locally when cancel is requested, even
    // when it ignores the interrupt. Keep Stop in charge: cancel answers,
    // then the kill runs and settles the turn.
    if (
      killOnStop &&
      turn.stopping &&
      !turn.providerEnded &&
      !turn.stopKillRequested &&
      live(turn)
    ) {
      return;
    }
    active = undefined;
    clearStop(turn);
    if (disposed) return;
    rejectPendingGuidance(new GuidanceRefused("missed"));
    for (const pending of steering.values()) {
      if (pending.turn === turn) pending.startGrace();
    }
    for (const message of state.pendingSteers) {
      frontOrder.set(message.id, pendingOrder.get(message.id)!);
      pendingOrder.delete(message.id);
    }
    const failure =
      !turn.stopping && result.status === "failed"
        ? buildFailure(
            turn,
            state.turn!.request,
            deps.providerLabel,
            result.error,
          )
        : undefined;
    turn.failed = failure !== undefined;
    // A failure holds everything that waited for the failed turn; a stop
    // already held the queue when it was pressed. Steers that never reached
    // the turn are held in both cases. Later sends stay free and go first.
    const holds = failure
      ? holding(state.holds, {
          type: "hold",
          owner: "failure",
          ids: [...state.pendingSteers, ...state.queue].map((m) => m.id),
        })
      : turn.stopping
        ? holding(state.holds, {
            type: "hold",
            owner: "stop",
            ids: state.pendingSteers.map((m) => m.id),
          })
        : state.holds;
    // A steer the turn never took joins a hold that covers new rows (a
    // waiting move), so it is not started here before the move.
    const covered = coversNew(holds)
      ? holding(
          holds,
          ...state.pendingSteers.map((m) => ({ type: "added" as const, id: m.id })),
        )
      : holds;
    const prepended = prepend(state.pendingSteers);
    const queue = [
      ...prepended.filter((m) => !heldBy(covered, m.id)),
      ...prepended.filter((m) => heldBy(covered, m.id)),
    ];
    const status =
      turn.stopping || result.status === "interrupted"
        ? "stopped"
        : failure
          ? "failed"
          : "completed";
    // A later clean turn supersedes a failed confirmation, never a pending kill.
    if (status === "completed" && killing?.failed) killing = undefined;
    change(
      {
        phase: failure ? "failed" : "idle",
        compacting: false,
        queue,
        holds: covered,
        pendingSteers: [],
        requests: [],
        // A compaction failure holds the queue but has no message to retry.
        failure: state.compacting ? undefined : failure,
        lastEnding: failure
          ? { status: "failed", at: now(), kind: failure.kind }
          : { status: status as "completed" | "stopped", at: now() },
      },
      reason ?? (failure ? `turn failed: ${failure.kind}` : `turn ${status}`),
    );
    pump();
  }

  function steer(turn: LiveTurn, message: QueuedMessage, rank: number, selection?: Selection): void {
    let timer: unknown;
    let preparing = false;
    const finish = (error?: { value: unknown }) => {
      if (!steering.delete(rank)) return;
      if (timer !== undefined) clearTimer(timer);
      // Wake waiters after this steer's requeue below has landed.
      const wake = () => {
        if (steering.size > 0) return;
        const waiters = steerWaiters;
        steerWaiters = [];
        for (const done of waiters) done();
      };
      if (disposed) {
        wake();
        return;
      }
      const patch: Partial<RuntimeSnapshot> = {
        steeringIds: inFlight().map(m => m.id),
      };
      let reason = "steer accepted";
      if (error) {
        const missed = error.value instanceof TurnNotReadyError;
        const row = { ...message, error: missed ? undefined : detail(error.value) };
        if (!missed && state.visibleQueue?.some(m => m.id === row.id)) {
          const waiting = new Set(state.queue.map(m => m.id));
          patch.queue = state.visibleQueue.filter(m => waiting.has(m.id) || m.id === row.id)
            .map(m => m.id === row.id ? row : m);
        } else {
          frontOrder.set(message.id, rank);
          patch.queue = prepend([row]);
        }
        // A steer that missed a running turn runs next; one cut off by Stop
        // or a failure, or refused with an error, waits for the user.
        if (!missed || turn.stopping || turn.failed) {
          patch.holds = holding(state.holds, {
            type: "hold",
            owner: turn.stopping ? "stop" : "failure",
            // Even after a failure or Stop, an unconfirmed steer may have
            // arrived: only the user sends it again, never an app release.
            key: missed ? undefined : `refused:${message.id}`,
            ids: [message.id],
          });
        }
        // Retry can release a failure, but a waiting move still owns the row.
        if (coversNew(state.holds)) {
          patch.holds = holding(patch.holds ?? state.holds, {
            type: "added",
            id: message.id,
          });
        }
        reason = missed
          ? "steer missed turn: queued at front"
          : `steer failed: ${detail(error.value)}`;
      }
      change(patch, reason);
      pump();
      wake();
    };
    steering.set(rank, {
      message,
      turn,
      startGrace: () => {
        // No provider call yet. Put it first as soon as settlement has run.
        if (preparing) {
          queueMicrotask(() => finish({ value: new TurnNotReadyError("Turn ended during preparation") }));
        } else {
          timer = setTimer(() => finish({ value: new Error(UNCONFIRMED) }), STEER_GRACE_MS);
        }
      },
    });
    change(
      {
        ...selection,
        steeringIds: inFlight().map(m => m.id),
        pendingSteers: state.pendingSteers.filter((m) => m.id !== message.id),
      },
      "steer requested",
      () => {
        if (!live(turn) || turn.stopping) {
          finish({ value: new TurnNotReadyError("turn stopped before steer") });
          return;
        }
        try {
          void deps.port.steer(message, {
            preparing: () => { preparing = true; },
            beginDelivery: () => {
              if (!live(turn) || turn.stopping || turn.providerEnded || !steering.has(rank)) return false;
              preparing = false;
              return true;
            },
            waiting: () => !disposed && steering.has(rank),
          }).then(
            () => finish(),
            (value: unknown) => finish({ value }),
          );
        } catch (value) {
          finish({ value });
        }
      },
    );
    // Do not guard finish with live(turn): a late rejection still owns this message.
  }

  function guideSteer(
    turn: LiveTurn,
    message: QueuedMessage,
    rank: number,
    done: (error?: unknown) => void,
  ): void {
    let timer: unknown;
    let preparing = false;
    const finish = (error?: { value: unknown }) => {
      if (!steering.delete(rank)) return;
      if (timer !== undefined) clearTimer(timer);
      const wake = () => {
        if (steering.size > 0) return;
        const waiters = steerWaiters;
        steerWaiters = [];
        for (const settle of waiters) settle();
      };
      if (disposed) {
        wake();
        done(new GuidanceRefused("disposed"));
        return;
      }
      change(
        { steeringIds: inFlight().map((m) => m.id) },
        error ? "guidance failed" : "guidance accepted",
      );
      // The chat's own rows waited for this answer too.
      pump();
      if (error) {
        done(
          error.value instanceof TurnNotReadyError
            ? new GuidanceRefused("missed")
            : error.value,
        );
      } else done();
      wake();
    };
    steering.set(rank, {
      message,
      turn,
      startGrace: () => {
        if (preparing) {
          queueMicrotask(() =>
            finish({ value: new TurnNotReadyError("Turn ended during preparation") }),
          );
        } else {
          timer = setTimer(() => finish({ value: new Error(UNCONFIRMED) }), STEER_GRACE_MS);
        }
      },
    });
    change(
      { steeringIds: inFlight().map((m) => m.id) },
      "guidance requested",
      () => {
        if (!live(turn) || turn.stopping) {
          finish({ value: new TurnNotReadyError("turn stopped before steer") });
          return;
        }
        try {
          void deps.port.steer(message, {
            preparing: () => {
              preparing = true;
            },
            beginDelivery: () => {
              if (!live(turn) || turn.stopping || turn.providerEnded || !steering.has(rank))
                return false;
              preparing = false;
              return true;
            },
            waiting: () => !disposed && steering.has(rank),
          }).then(
            () => finish(),
            (value: unknown) => finish({ value }),
          );
        } catch (value) {
          finish({ value });
        }
      },
    );
  }

  function flushGuidance(turn: LiveTurn): void {
    while (pendingGuidance.length && live(turn) && !turn.stopping) {
      const entry = pendingGuidance.shift()!;
      if (entry.timer !== undefined) clearTimer(entry.timer);
      guideSteer(turn, entry.message, entry.rank, entry.done);
    }
  }

  function flushSteers(turn: LiveTurn): void {
    if (flushingSteers) return;
    flushingSteers = true;
    try {
      while (live(turn) && !turn.stopping && state.pendingSteers.length) {
        const message = state.pendingSteers[0];
        const rank = pendingOrder.get(message.id)!;
        pendingOrder.delete(message.id);
        steer(turn, message, rank);
      }
    } finally {
      flushingSteers = false;
    }
    // Guidance given while the follow-ups went out goes right behind them.
    if (turn.accepted) flushGuidance(turn);
  }

  function accept(turn: LiveTurn): void {
    if (!live(turn) || turn.accepted) return;
    turn.accepted = true;
    change(
      {
        phase: turn.stopping ? "stopping" : "running",
        turn: { ...state.turn!, acceptedAt: now() },
      },
      "provider accepted",
    );
    flushSteers(turn);
    stopForSendNow(turn);
  }

  /** The agent takes nothing mid-turn, so the message picked with Send now
   * stops the turn and runs next. A turn still starting is stopped once the
   * agent has it, so the agent knows both messages. */
  function stopForSendNow(turn: LiveTurn): void {
    const head = state.queue[0];
    if (
      !turn.stopFor ||
      !turn.accepted ||
      turn.stopping ||
      !live(turn) ||
      // Removed, moved, held or opened for editing since: it waits instead.
      head?.id !== turn.stopFor ||
      isHeld(head) ||
      head.id === state.editingId ||
      deps.canStart?.() === false
    ) {
      return;
    }
    execute({ type: "stop" }, true);
  }

  function event(turn: LiveTurn, event: HarnessEvent): void {
    if (!live(turn)) return;
    if (event.type === "turn.ready" || event.type === "turn.started")
      accept(turn);
    if (!live(turn)) return;
    if (event.type === "turn.started") {
      change(
        { turn: { ...state.turn!, providerTurnId: event.providerTurnId } },
        "provider turn id",
      );
    } else if (event.type === "usage.limited") {
      turn.limited = true;
      turn.resetsAt = event.resetsAt;
    } else if (
      limitFromError &&
      event.type === "session.error" &&
      usageLimitFromError(event.message)
    ) {
      // Adapters that report exhausted accounts as plain errors (Cursor).
      turn.limited = true;
      // A later limit error without a reset time keeps the one already read.
      turn.resetsAt = usageLimitFromError(event.message)?.resetsAt ?? turn.resetsAt;
    } else if (
      event.type === "approval.requested" ||
      event.type === "question.asked"
    ) {
      const kind =
        event.type === "approval.requested" ? "approval" : "question";
      const key = `${kind}:${event.requestId}`;
      // Replayed requests must not permit a second provider response.
      if (requestHistory.get(key)?.seq !== turn.seq) {
        requestHistory.set(key, { seq: turn.seq, answered: false });
        change(
          {
            requests: [
              ...state.requests,
              {
                kind,
                requestId: event.requestId,
                turnSeq: turn.seq,
                status: "pending",
              },
            ],
          },
          `${kind} requested`,
        );
      }
    } else if (
      event.type === "approval.resolved" ||
      event.type === "question.resolved"
    ) {
      const kind = event.type === "approval.resolved" ? "approval" : "question";
      requestHistory.set(`${kind}:${event.requestId}`, {
        seq: turn.seq,
        answered: true,
      });
      change(
        {
          requests: state.requests.filter(
            (r) => r.kind !== kind || r.requestId !== event.requestId,
          ),
        },
        `${kind} resolved`,
      );
    }
    if (live(turn)) deps.onEvent?.(event);
  }

  function activate(turn: LiveTurn): void {
    active = turn;
    // Answers are checked against the live turn; older history is never read.
    for (const [key, entry] of requestHistory)
      if (entry.seq < turn.seq - 1) requestHistory.delete(key);
  }

  function begin(
    request: QueuedMessage | undefined,
    reason: string,
    queue = state.queue,
  ): void {
    const turn: LiveTurn = {
      seq: ++seq,
      accepted: false,
      stopping: false,
      limited: false,
      ended: false,
      failed: false,
    };
    activate(turn);
    const clean = request ? { ...request, error: undefined } : placeholderRequest(seq);
    if (request) frontOrder.delete(request.id);
    change(
      {
        phase: "starting",
        compacting: !request,
        turn: { seq, request: clean, startedAt: now(), compaction: request ? undefined : true },
        failure: undefined,
        queue,
        // The first turn after a restart ends the hold the restart put on the
        // saved follow-ups: they go on after it, in order.
        holds: holding(state.holds, { type: "release", owner: "quit" }),
        editingId: state.editingId === request?.id ? undefined : state.editingId,
        requests: [],
      },
      reason,
      () => {
        if (!live(turn)) return;
        try {
          const sink: TurnSink = {
            accepted: () => accept(turn),
            event: (e) => event(turn, e),
            providerEnded: (ended = true) => {
              turn.providerEnded = ended;
            },
          };
          const work = request
            ? deps.port.start(immutable(clean), sink)
            : deps.port.compact!(sink);
          void work.then(
            (result) => {
              turn.ended = true;
              settle(turn, result);
            },
            (error: unknown) => {
              turn.ended = true;
              settle(turn, { status: "failed", error: detail(error) });
            },
          );
        } catch (error) {
          turn.ended = true;
          settle(turn, { status: "failed", error: detail(error) });
        }
      },
    );
  }

  function send(message: QueuedMessage, mode: FollowUpMode | "sendNow" = "queue", selection?: Selection, wait = false): void {
    const owned = immutable(message);
    if (active) {
      // A restricted message needs its own checked turn, even on Send now.
      const checkedTurn = owned.habitTurn || owned.appTarget;
      const wantsSteer = mode !== "queue" && !state.compacting && !active.stopping && !checkedTurn;
      const cannotSteer = wantsSteer && deps.abilities?.steer === false;
      if (wantsSteer && !cannotSteer) {
        const rank = ++order;
        if (
          state.phase === "starting" ||
          state.pendingSteers.length ||
          flushingSteers
        ) {
          pendingOrder.set(owned.id, rank);
          change(
            { ...selection, pendingSteers: [...state.pendingSteers, owned] },
            "steer waiting for acceptance",
          );
          if (active?.accepted) flushSteers(active);
        } else steer(active, owned, rank, selection);
      } else if (mode === "sendNow") {
        // Keep the selected row first even when settlement sorts missed steers.
        frontOrder.set(owned.id, 0);
        change(
          {
            ...selection,
            queue: [owned, ...(selection?.queue ?? state.queue)],
            holds: holding(selection?.holds ?? state.holds, { type: "added", id: owned.id }),
          },
          cannotSteer ? "cannot steer: queued to send next" : "queued to send next",
        );
        // Also while it is stopping already, so that a Stop after this holds the row.
        if (active && !wait && deps.abilities?.steer === false && !state.compacting && !checkedTurn) {
          active.stopFor = owned.id;
          stopForSendNow(active);
        }
      } else change(enqueue(owned), cannotSteer ? "cannot steer: message queued" : "message queued");
    } else if (
      steering.size ||
      coversNew(state.holds) ||
      state.queue.some((m) => !isHeld(m))
    ) {
      // Free messages wait their turn; a held queue never blocks a send,
      // except an app hold, which takes the send with the rest.
      change(enqueue(owned), "message queued");
      pump();
    } else begin(owned, "send");
  }

  function answer(
    command: Extract<RuntimeCommand, { type: "approve" | "answer" }>,
  ): RejectReason | undefined {
    const kind = command.type === "approve" ? "approval" : "question";
    const history = requestHistory.get(`${kind}:${command.requestId}`);
    if (!history) return "unknown-request";
    // A stopping turn's requests were cancelled with it.
    if (!active || history.seq !== active.seq || active.stopping)
      return "stale-request";
    if (history.answered) return "already-answered";
    history.answered = true;
    const requests = state.requests.map((r): PendingRequest =>
      r.kind === kind && r.requestId === command.requestId
        ? {
            ...r,
            status: "answered",
            ...(command.type === "approve"
              ? { decision: command.decision }
              : { reply: command.reply }),
          }
        : r,
    );
    change({ requests }, `${kind} answered`);
    const turn = active;
    try {
      if (command.type === "approve")
        deps.port.respondApproval(command.requestId, command.decision);
      else {
        const delivered = deps.port.respondQuestion(
          command.requestId,
          command.reply,
        );
        const reopen = (why: string) =>
          reopenQuestion(turn, history, command.requestId, why);
        if (delivered)
          void delivered.then(
            (ok) => ok || reopen("not delivered"),
            (error: unknown) => reopen(detail(error)),
          );
      }
    } catch (error) {
      change({}, `${kind} response failed: ${detail(error)}`);
    }
    return undefined;
  }

  /** An answer that never reached the provider: its turn may take another. */
  function reopenQuestion(
    turn: LiveTurn,
    history: { answered: boolean },
    requestId: number,
    why: string,
  ): void {
    if (!live(turn) || turn.stopping) return;
    history.answered = false;
    const requests = state.requests.map((r): PendingRequest =>
      r.kind === "question" && r.requestId === requestId
        ? {
            kind: r.kind,
            requestId: r.requestId,
            turnSeq: r.turnSeq,
            status: "pending",
          }
        : r,
    );
    change({ requests }, `question answer failed (${why}); open again`);
  }

  /** The user's Stop holds everything that waits. */
  function heldByStop(): QueueHolds {
    return holding(state.holds, {
      type: "hold",
      owner: "stop",
      ids: [...state.queue, ...state.pendingSteers].map((m) => m.id),
    });
  }

  function execute(command: RuntimeCommand, forSendNow = false): RejectReason | undefined {
    switch (command.type) {
      case "send":
        send(command.message, command.mode);
        break;
      case "report":
        report(immutable(command.message), command.atLimit);
        break;
      case "compact":
        // A late steer miss from the preceding turn can still start a send.
        if (active || steering.size) return "busy";
        if (!deps.port.compact) return "unsupported";
        begin(undefined, "compact");
        break;
      case "retry":
        if (
          state.phase !== "failed" ||
          !state.failure ||
          isProviderTurn(state.turn)
        )
          return "not-failed";
        if (steering.size) return "held";
        begin(state.failure.request, "retry");
        break;
      case "job.stop":
        return stopProviderJob(state.jobs, deps.port, command.id);
      case "stop": {
        const turn = active;
        if (!turn) return "not-busy";
        if (turn.stopping) {
          // Stop pressed while Send now was stopping the turn: nothing starts.
          if (turn.stopFor) {
            turn.stopFor = undefined;
            change({ holds: heldByStop() }, "stop requested");
          }
          break;
        }
        if (!forSendNow) turn.stopFor = undefined;
        turn.stopping = true;
        const customStop = killOnStop || customDeadline;
        // Keep the default log sequence. For a custom deadline, report the
        // elapsed time on confirmation, once the child has actually exited.
        const fallback = `stop fallback: killed after ${stopKillAfterMs} ms`;
        const finishStop = (reason: string) => {
          if (!live(turn) && pendingStop !== turn) return;
          // The provider already ended its turn; only the port's bookkeeping
          // is slow. Killing would take its background jobs down with it.
          if (turn.providerEnded) {
            settle(
              turn,
              { status: "interrupted" },
              "stop fallback: provider ended, port still finishing",
            );
            return;
          }
          // The turn settles now, but the child is only gone once the kill
          // lands: `stopped()` waits for it (a continuation must not start a
          // second agent beside one that may still be writing).
          turn.stopKillRequested = true;
          const kill = new Promise<void>((resolve, reject) => {
            try {
              deps.port.kill().then(resolve, reject);
            } catch (error) {
              reject(error);
            }
          });
          // The runtime can already accept another turn. A second stop
          // must not release the checkout before both children have exited.
          const promise = killing
            ? Promise.allSettled([killing.promise, kill]).then((results) => {
                for (const result of results) {
                  if (result.status === "rejected") throw result.reason;
                }
              })
            : kill;
          const confirmation = { promise, failed: false };
          killing = confirmation;
          promise.then(
            () => {
              if (killing !== confirmation) return;
              killing = undefined;
              change({}, customDeadline ? fallback : "stop confirmed");
            },
            (error: unknown) => {
              confirmation.failed = true;
              if (disposed && customStop) reportKill(error);
              else guarded("stop kill log", () => logError(turn, `stop kill failed: ${detail(error)}`));
            },
          );
          settle(turn, { status: "interrupted" }, reason);
        };
        const timeoutReason = customDeadline
          ? `stop fallback: kill requested after ${stopKillAfterMs} ms`
          : fallback;
        const cancelled = () => {
          // The port can still start a repair while finishing an ended turn.
          if (killOnStop && !turn.providerEnded) finishStop("stop: kill requested");
        };
        const cancelFailed = (error: unknown) => {
          // Even formatting the rejection can throw. Start the kill first.
          cancelled();
          guarded("stop cancel log", () => logError(turn, `stop cancel failed: ${detail(error)}`));
        };
        const requestStop = () => {
          turn.timer = setTimer(() => finishStop(timeoutReason), stopKillAfterMs);
          try {
            void deps.port.cancel().then(cancelled, cancelFailed);
          } catch (error) {
            // Let an already-resolved turn settle first, as for a rejected cancel.
            if (killOnStop) queueMicrotask(() => cancelFailed(error));
            else cancelFailed(error);
          }
        };
        // Arm a pending Stop before subscribers can dispose or throw. Keep
        // the default port's notification order unchanged.
        if (customStop) pendingStop = turn;
        // Stop holds what waits now; anything sent while stopping runs next.
        // Send now stops the turn for its own message, so it holds nothing.
        change(
          {
            phase: "stopping",
            holds: forSendNow ? state.holds : heldByStop(),
          },
          forSendNow ? "stop requested: send now" : "stop requested",
          customStop ? requestStop : undefined,
        );
        if (!customStop) requestStop();
        break;
      }
      case "approve":
      case "answer":
        return answer(command);
      case "queue.first": {
        const first = immutable(command.message);
        frontOrder.set(first.id, 0);
        change(
          {
            queue: [first, ...state.queue],
            holds: holding(state.holds, { type: "added", id: first.id }),
          },
          "queued to go first",
        );
        // From a listener the turn end is still being told: its own pump,
        // or this one, runs once every listener has heard it.
        if (notifying) queueMicrotask(pump);
        else pump();
        break;
      }
      case "queue.pause":
        change(
          {
            holds: holding(state.holds, {
              type: "hold",
              owner: "user",
              ids: state.queue.map((m) => m.id),
            }),
          },
          "queue paused",
        );
        break;
      case "queue.resume":
        change({ holds: holding(state.holds, { type: "resume" }) }, "queue resumed");
        pump();
        break;
      case "queue.hold":
        change(
          {
            holds: holding(state.holds, {
              type: "hold",
              owner: command.owner,
              key: command.key,
              ids: state.queue.map((m) => m.id),
            }),
          },
          `queue held: ${command.owner}`,
        );
        break;
      case "queue.release":
        change(
          {
            holds: holding(state.holds, {
              type: "release",
              owner: command.owner,
              key: "key" in command ? command.key : undefined,
            }),
          },
          `queue released: ${command.owner}`,
        );
        pump();
        break;
      case "queue.editing":
        change({ editingId: command.id }, "queue editing changed");
        pump();
        break;
      default: {
        const commandId = command.type === "queue.replace" ? command.message.id : command.id;
        const index = state.queue.findIndex((m) => m.id === commandId);
        if (index < 0) return "unknown-message";
        if (command.type === "queue.sendNow" && !canSendNow(state.holds, command.id))
          return "held";
        const queue = [...state.queue];
        const message = queue[index];
        if (command.type === "queue.edit") {
          queue[index] = {
            ...message,
            text: command.text,
            attachments: command.attachments ?? message.attachments,
            error: undefined,
          };
          // A correction releases only this steer's refusal. A failed turn or Stop still holds it.
          const holds = holding(state.holds, { type: "release", owner: "failure", key: `refused:${message.id}` });
          const editingId = message.error && state.editingId === message.id ? undefined : state.editingId;
          change({ queue, holds, editingId }, "queue message edited");
          return undefined;
        } else if (command.type === "queue.replace") {
          queue[index] = immutable(command.message);
          change({ queue }, "queued message replaced");
          return undefined;
        } else if (command.type === "queue.move") {
          const visibleQueue = moveQueuedMessage(state.visibleQueue ?? queue, message, command.index);
          const waiting = new Set(queue.map(m => m.id));
          change({ queue: visibleQueue.filter(m => waiting.has(m.id)), visibleQueue }, "queue message moved");
        } else {
          queue.splice(index, 1);
          frontOrder.delete(message.id);
          const selection = {
            queue,
            holds: holding(state.holds, { type: "left", id: message.id }),
            editingId: state.editingId === message.id ? undefined : state.editingId,
          };
          if (command.type === "queue.sendNow") {
            const selected = { ...message, error: undefined };
            if (active) send(selected, "sendNow", selection, command.wait);
            else if (steering.size) {
              frontOrder.set(message.id, 0);
              change({ ...selection, queue: [selected, ...queue] }, "queued to send next");
            } else begin(selected, "queue send now", queue);
          } else {
            // Its open editor may have held the next message back.
            const blocked = state.editingId === message.id;
            change(selection, "queue message removed");
            if (!blocked) return undefined;
          }
        }
        pump();
      }
    }
    return undefined;
  }

  if (BUSY_PHASES.has(state.phase)) {
    change(
      {
        phase: "interrupted",
        lastEnding: { status: "interrupted", at: now(), reason: "app-quit" },
        holds: holding(state.holds, {
          type: "hold",
          owner: "quit",
          ids: state.queue.map((m) => m.id),
        }),
      },
      "restored after quit",
    );
  } else if (deps.restore && state.queue.length) {
    // Even an idle save may contain a steer whose acknowledgement was pending.
    // Rows a saved hold already covers keep it; the rest join the newest
    // saved hold (its reason stays on screen), or a quit hold.
    const free = state.queue.filter((m) => !isHeld(m)).map((m) => m.id);
    const owner = holdOwner(
      state.holds,
      state.queue.map((m) => m.id),
    );
    const saved = owner
      ? [...state.holds]
          .filter((h) => h.owner === owner)
          .sort((a, b) => b.seq - a.seq)[0]
      : undefined;
    change(
      {
        holds: holding(state.holds, {
          type: "hold",
          owner: saved?.owner ?? "quit",
          // The kept hold is only for what an earlier restart must not
          // send, and a refusal only for its own row; newer rows go on with Continue.
          key: saved?.key === KEPT_QUIT_HOLD || saved?.key?.startsWith("refused:") ? undefined : saved?.key,
          ids: free,
        }),
      },
      "restored held queue",
    );
  }

  // What a restart must not send by itself: a steer the agent never confirmed
  // (it may have arrived), and a queue nobody touched for a day.
  if (deps.restore && state.queue.length) {
    const savedAt =
      deps.restore.savedAt ??
      deps.restore.lastEnding?.at ??
      deps.restore.turn?.startedAt;
    const stale = savedAt === undefined || now() - savedAt > STALE_QUEUE_MS;
    const waiting = new Set(state.queue.map((m) => m.id));
    const kept = stale
      ? [...waiting]
      : (deps.restore.unconfirmed ?? []).filter((id) => waiting.has(id));
    if (kept.length) {
      change(
        {
          holds: holding(state.holds, {
            type: "hold",
            owner: "quit",
            key: KEPT_QUIT_HOLD,
            ids: kept,
          }),
        },
        stale ? "restored an old queue" : "restored unconfirmed steers",
      );
    }
  }

  let unwatch = watchProviderSession({
    port: deps.port,
    isDisposed: () => disposed,
    now,
    nextSeq: () => ++seq,
    snapshot: () => state,
    active: () => active,
    activate,
    onEvent: event,
    settle: (turn, result) => settle(turn, result),
    change: (patch, reason) => change(patch, reason),
    logIgnored: logOnly,
  });

  return {
    sessionId: deps.sessionId,
    snapshot: () => state,
    unsent: () => persisted(state).queue,
    async stopped() {
      // Another stop can replace the confirmation while we wait for a kill
      // or for a pending steer to come back as a queued row.
      while (pendingStop || killing || steering.size > 0) {
        if (pendingStop) {
          await new Promise<void>((done) => stopWaiters.add(done));
          continue;
        }
        const confirmation = killing;
        try {
          await (confirmation?.promise ?? steersSettled());
        } catch (error) {
          // A replacement waits for both kills and carries this failure forward.
          if (!killing || killing === confirmation) throw error;
        }
      }
    },
    subscribe(listener) {
      if (!disposed) listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatch(command): RuntimeReceipt {
      const reason = disposed ? "disposed" : execute(command);
      return reason
        ? { accepted: false, reason, revision: state.revision }
        : { accepted: true, revision: state.revision };
    },
    guide(message: QueuedMessage) {
      if (disposed) return Promise.reject(new GuidanceRefused("disposed"));
      return new Promise<void>((resolve, reject) => {
        const owned = immutable(message);
        guidedIds.add(owned.id);
        const done = (error?: unknown) => {
          guidedIds.delete(owned.id);
          if (error === undefined) resolve();
          else reject(error);
        };
        if (!active || state.compacting || active.stopping || state.phase === "stopping") {
          done(new GuidanceRefused("not-busy"));
          return;
        }
        if (deps.abilities?.steer === false) {
          done(new GuidanceRefused("unsupported"));
          return;
        }
        const turn = active;
        const rank = ++order;
        if (
          state.phase === "starting" ||
          !turn.accepted ||
          state.pendingSteers.length > 0 ||
          flushingSteers ||
          pendingGuidance.length > 0
        ) {
          const entry: PendingGuidance = { message: owned, rank, done };
          // Whoever gave it waits for the answer: a turn stuck starting must
          // not hold them, and it must not be sent after they were told no.
          entry.timer = setTimer(() => {
            const at = pendingGuidance.indexOf(entry);
            if (at < 0) return;
            pendingGuidance.splice(at, 1);
            done(new GuidanceRefused("starting"));
          }, GUIDANCE_START_WAIT_MS);
          pendingGuidance.push(entry);
          // Nothing else sends it once the turn is accepted; the waiting
          // follow-ups go first.
          if (turn.accepted) flushSteers(turn);
          return;
        }
        guideSteer(turn, owned, rank, done);
      });
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      rejectPendingGuidance(new GuidanceRefused("disposed"));
      if (unwatch) {
        const stop = unwatch;
        unwatch = undefined;
        guarded("unwatch", stop);
      }
      listeners.clear();
      notifications.length = 0;
      const turn = active;
      active = undefined;
      for (const pending of steering.values()) {
        if (pending.turn === turn) pending.startGrace();
      }
      if (pendingStop) {
        disposal = Promise.resolve();
        return disposal;
      }
      if (turn) clearStop(turn);
      // A stop already asked; otherwise ask now. Either way the child is
      // killed if the turn has not ended in time, so a hung provider never
      // blocks the session's next runtime.
      if (turn)
        setTimer(() => {
          if (turn.ended || turn.providerEnded) return;
          try {
            void deps.port.kill().catch(reportKill);
          } catch (error) {
            reportKill(error);
          }
        }, stopKillAfterMs);
      disposal = !turn
        ? Promise.resolve()
        : Promise.resolve().then(() =>
            turn.stopping ? undefined : deps.port.cancel(),
          );
      return disposal;
    },
  };
}
