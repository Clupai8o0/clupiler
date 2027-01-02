/**
 * Desktop glue for SessionRuntime: one runtime per local Codex, Claude,
 * Cursor, Grok or Antigravity session, its saved state, and the projection of
 * its snapshot onto the `Session` the UI draws. App.tsx supplies the turn
 * pipeline through `AppTurnHooks`; it never decides queue, steer or stop itself
 * for these sessions.
 */
import { report } from "../../../platform/errors/report";
import { stopAndWaitForSessionExit } from "../../../integrations/harness/core/child";
import {
  canSteerHarness,
  getHarness,
} from "../../../integrations/harness/core/registry";
import { TurnNotReadyError } from "../../../integrations/harness/core/types";
import type { ApprovalDecision, HarnessEvent } from "../../../integrations/harness/core/types";
import { sameProviderAccountId } from "../../providers/model/providerAccounts";
import { isAddedHarness } from "../model/addedAgents";
import { pendingComposerSwitch } from "../model/handoff";
import { pausedForRowErrors } from "../model/messageQueue";
import type { QueueHold } from "../model/queueHolds";
import { harnessTitle, type QueuedMessage, type Session } from "../model/session";
import type { UserQuestionReply } from "../model/userQuestion";
import { isProviderTurn, sameJobs } from "./providerTurns";
import { createSessionRuntime } from "./sessionRuntime";
import {
  BUSY_PHASES,
  STOP_KILL_AFTER_MS,
  type PersistedRuntime,
  type PortSessionHandler,
  type PortTurnResult,
  type RuntimeAbilities,
  type RuntimeSnapshot,
  type SessionRuntime,
  type SteerGuard,
  type TurnSink,
} from "./runtimeTypes";
import {
  forgetRuntime,
  saveRuntime,
  savedRuntime,
} from "../data/chatStateStore";

/** The App's turn pipeline, read through a ref so closures stay current. */
export type AppTurnHooks = {
  startTurn(sessionId: string, request: QueuedMessage, sink: TurnSink): Promise<PortTurnResult>;
  compactTurn?(sessionId: string, sink: TurnSink): Promise<PortTurnResult>;
  steerTurn(sessionId: string, message: QueuedMessage, guard: SteerGuard): Promise<void>;
  /** Interrupt the turn. `killed` is given for an agent the runtime kills on
   * Stop: it settles once that kill has been sent, and the stopped turn's
   * checkpoint must wait for it (the agent may write until it dies). */
  /* `only`: the chat has left this runtime for another agent. The stop then
   * reaches just the agent named, and nothing of the chat is touched. */
  cancelTurn(sessionId: string, killed?: Promise<void>, only?: Session["harness"]): Promise<void>;
  killTurn(sessionId: string, only?: Session["harness"]): Promise<void>;
  respondApproval(sessionId: string, requestId: number, decision: ApprovalDecision): void;
  respondQuestion(sessionId: string, requestId: number, reply: UserQuestionReply): void | Promise<boolean>;
  /** Slot 2: subscribe to provider-started turns and job changes. */
  watchSession?(sessionId: string, handler: PortSessionHandler): () => void;
  /** Slot 2: stop one background job. */
  stopJob?(sessionId: string, id: string): Promise<void>;
  /** Called synchronously after every runtime change. */
  changed(sessionId: string, snapshot: RuntimeSnapshot, previous: RuntimeSnapshot | undefined): void;
  /** Transcript events for the session (the App's batched reducer). */
  event?(sessionId: string, event: HarnessEvent): void;
  /** Whether the chat still runs its turns on this runtime. */
  canStart?(sessionId: string): boolean;
  /** The app paused the chat's queue to move it to another account, so the
   * continue lets it go again (owner `failure`, never the user's own pause). */
  queuePausedByMove?(sessionId: string): boolean;
};

/** How long a stopped turn's checkpoint waits for the runtime's kill. */
export const KILL_WAIT_MS = STOP_KILL_AFTER_MS + 1000;

/** The local harnesses moved onto the runtime, beside every added agent (their
 * ids are made up per agent, so they are matched by shape). Every other provider
 * keeps the old path until its slot. Remote (host) sessions have their own owner. */
const RUNTIME_HARNESSES: ReadonlySet<Session["harness"]> = new Set([
  "codex",
  "claude",
  "cursor",
  "grok",
  "antigravity",
  "opencode",
  "fx",
  "hermes",
  "deepseek",
  "devin",
  "pi",
  "omp",
]);

export function usesSessionRuntime(session: Pick<Session, "harness">, remote: boolean): boolean {
  return !remote && (RUNTIME_HARNESSES.has(session.harness) || isAddedHarness(session.harness));
}

/** What a moved agent can do; Codex and Claude keep the runtime defaults. */
export function runtimeAbilities(harness: Session["harness"]): RuntimeAbilities | undefined {
  if (harness === "codex" || harness === "claude") {
    return undefined;
  }
  return { steer: canSteerHarness(harness), stop: "kill", limitFromError: true };
}

/** Whether the agent has a runtime slot (Codex and Claude keep every slot). */
function hasRuntimeSlot(
  harness: Session["harness"],
  slot: "compactContext" | "watchSession" | "stopJob",
): boolean {
  if (harness === "codex" || harness === "claude") {
    return true;
  }
  return getHarness(harness)?.[slot] != null;
}

export function loadRuntimeState(sessionId: string): PersistedRuntime | undefined {
  return savedRuntime(sessionId);
}

export function saveRuntimeState(state: PersistedRuntime): void {
  saveRuntime(state);
}

export function removeRuntimeState(sessionId: string): void {
  forgetRuntime(sessionId);
}

const runtimes = new Map<string, SessionRuntime>();
const registryListeners = new Set<() => void>();
const runtimeMadeFor = new WeakMap<SessionRuntime, { harness: string; account?: string }>();
const retireRuntimeCallbacks = new WeakMap<SessionRuntime, () => void>();

export function runtimeFor(sessionId: string): SessionRuntime | undefined {
  return runtimes.get(sessionId);
}

/** Whether the chat's runtime was made for an agent or account the chat has moved away from. */
export function runtimeOutgoing(session: Session): boolean {
  const runtime = runtimes.get(session.id);
  if (!runtime) {
    return false;
  }
  const tag = runtimeMadeFor.get(runtime);
  if (!tag) {
    return false;
  }
  if (tag.harness !== session.harness) {
    return true;
  }
  const pending = pendingComposerSwitch(session);
  if (pending && !sameProviderAccountId(tag.account, session.providerAccountId)) {
    return true;
  }
  return false;
}

/** Every live runtime, by session id (slot 5: the needs-you model reads them all). */
export function listRuntimes(): ReadonlyMap<string, SessionRuntime> {
  return runtimes;
}

/**
 * The runtime that owns the chat's turns now. `eligible` says whether the chat
 * runs on a runtime at all; one left from before a switch to another provider
 * keeps only its own unfinished turn, so Stop and answers reach the new one.
 */
export function owningRuntime(sessionId: string, eligible: boolean): SessionRuntime | undefined {
  const runtime = runtimes.get(sessionId);
  if (!runtime) {
    return undefined;
  }
  return eligible || BUSY_PHASES.has(runtime.snapshot().phase) ? runtime : undefined;
}

/**
 * What a chat that moved to another provider takes from its old runtime once
 * that runtime's own turn is over: what a quit would keep (`left`: follow-ups
 * not yet confirmed first, then the queue), all held until the user sends it,
 * since one still on its way may have reached the old turn. While the switch
 * is picked but not yet sent (`outgoing`), the chat still shows the old turn
 * and its queue; both are replaced here. Later, the chat's queue is the new
 * provider's, and what is left goes behind it in its own order (a copy the
 * chat still shows from the old turn moves back into that order).
 * A Mono has no queue to press Resume on: with `goOn` what is left stays
 * active and is sent on the new provider.
 */
export function takeOverMovedQueue(
  session: Session,
  left: readonly QueuedMessage[],
  outgoing: boolean,
  goOn = false,
): Session {
  const leftIds = new Set(left.map((m) => m.id));
  const have = session.queuedMessages ?? [];
  const queue = outgoing ? [...left] : [...have.filter((m) => !leftIds.has(m.id)), ...left];
  const sending = session.sendingQueuedMessageId;
  // The open editor keeps its draft; its row stays locked while it is still queued.
  const editing = session.editingQueuedMessageId;
  const stillEditing = editing !== undefined && queue.some((m) => m.id === editing) ? editing : undefined;
  const patch: Partial<Session> = {
    runtimeBusy: undefined,
    ...(outgoing ? { busy: false, turnReady: false, ...(session.jobs ? { jobs: undefined } : {}) } : {}),
    ...(sending !== undefined && (outgoing || leftIds.has(sending))
      ? { sendingQueuedMessageId: undefined }
      : {}),
    ...(outgoing || left.length
      ? {
          queuedMessages: queue.length ? queue : undefined,
          queueStatus: queue.length ? (left.length ? (goOn ? "active" : "paused") : session.queueStatus) : undefined,
          editingQueuedMessageId: stillEditing,
        }
      : {}),
  };
  const changed = (Object.keys(patch) as (keyof Session)[]).some((key) =>
    key === "queuedMessages"
      ? !sameQueue(session.queuedMessages, queue)
      : session[key] !== patch[key],
  );
  return changed ? { ...session, ...patch } : session;
}

/**
 * Whether a Mono's queue is sent on by itself after its chat moved to another
 * agent. A Mono shows no queue to press Resume on, so only what somebody
 * decided to hold waits: a pause, a Stop, a quit, a move under way, a failure
 * that was no usage limit (the move answers a limit), and a follow-up that
 * may have reached the old agent or was refused by it.
 */
export function monoQueueGoesOn(
  snapshot: Pick<RuntimeSnapshot, "steeringIds" | "holds"> & { failure?: { kind: string } },
): boolean {
  if (snapshot.steeringIds.length) return false;
  return snapshot.holds.every(
    (hold) =>
      hold.owner === "failure" &&
      !hold.key.startsWith("refused:") &&
      snapshot.failure?.kind === "limit",
  );
}

type RetryableOptions = {
  onSettled?: unknown;
  draftBlockId?: string;
  queuedMessageId?: string;
  resendEdited?: boolean;
  onResendRejected?: unknown;
  resumeFromLimit?: boolean;
};

/**
 * What a failed turn's send options keep for Retry: everything that says what
 * to send (a plan to build, CI context, an edit that replaces the last turn),
 * but not the draft or queue entry the first send used up, nor its caller,
 * who has had its answer. Once the provider has dropped the turn an edit
 * replaces (`rewound`), Retry sends the edit as a new message: editing again
 * would drop the turn before it.
 */
export function retryOptions<T extends RetryableOptions>(options: T, rewound = false): T {
  return {
    ...options,
    onSettled: undefined,
    draftBlockId: undefined,
    queuedMessageId: undefined,
    // The limit's hold was released by the first start. A retry must not
    // release the hold its own failure put on the queue.
    resumeFromLimit: undefined,
    ...(rewound ? { resendEdited: undefined, onResendRejected: undefined } : {}),
  };
}

/** Notified when a runtime is created or dropped (for React reads). */
export function subscribeRuntimeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

function registryChanged(): void {
  for (const listener of [...registryListeners]) {
    listener();
  }
  workChanged();
}

const workListeners = new Set<() => void>();

function workChanged(): void {
  for (const listener of [...workListeners]) {
    listener();
  }
}

/** Whether the runtime does something by itself: a turn, a background job,
 * or a message it is about to send. A held queue waits for the user. */
export function runtimeWorks(snapshot: RuntimeSnapshot): boolean {
  return (
    BUSY_PHASES.has(snapshot.phase) ||
    snapshot.compacting ||
    // A Stop the agent has not confirmed: its process may still be going.
    !!snapshot.stopUnconfirmed ||
    snapshot.jobs.length > 0 ||
    snapshot.pendingSteers.length > 0 ||
    snapshot.steeringIds.length > 0 ||
    snapshot.queue.some((message) => !snapshot.heldIds.includes(message.id))
  );
}

/** Work that goes on with nobody at the Mac. A turn waiting for an answer
 * and a queue whose next message is open for editing wait for the person,
 * as a held queue does. A Stop that was never confirmed is not work. */
export function runtimeWorksUnattended(snapshot: RuntimeSnapshot): boolean {
  if (snapshot.compacting || snapshot.jobs.length > 0) return true;
  if (BUSY_PHASES.has(snapshot.phase)) {
    // A turn that asked something goes nowhere until the answer comes, and
    // neither does the queue behind it.
    return !snapshot.requests.some((request) => request.status === "pending");
  }
  // The person pressed Stop. A kill that never confirms stays unconfirmed
  // for good, and the queue waits behind it: neither may hold the Mac awake.
  if (snapshot.stopUnconfirmed) return false;
  if (snapshot.pendingSteers.length > 0 || snapshot.steeringIds.length > 0) return true;
  const next = snapshot.queue.find((message) => !snapshot.heldIds.includes(message.id));
  return next !== undefined && next.id !== snapshot.editingId;
}

/** The chats in this window that keep going with nobody at the Mac. */
export function unattendedRuntimeIds(): string[] {
  const ids: string[] = [];
  for (const [id, runtime] of runtimes) {
    if (runtimeWorksUnattended(runtime.snapshot())) ids.push(id);
  }
  return ids;
}

/** The chats whose runtime still works in this window, open or not. */
export function workingRuntimeIds(): string[] {
  const ids: string[] = [];
  for (const [id, runtime] of runtimes) {
    if (runtimeWorks(runtime.snapshot())) ids.push(id);
  }
  return ids;
}

/** Notified when a runtime starts or stops working, is made or is dropped. */
export function subscribeRuntimeWork(listener: () => void): () => void {
  workListeners.add(listener);
  return () => workListeners.delete(listener);
}

/**
 * Who holds each row of a queue the window kept, in the runtime's terms. A
 * row the agent may already have waits for the user, as a refused steer does;
 * a usage limit's pause goes when the limit does; the user's own pause stays.
 * The rest is held the way a restart holds it, for the caller to release.
 */
function windowHolds(session: Session, pausedByMove = false): QueueHold[] {
  const queue = session.queuedMessages ?? [];
  const holds: QueueHold[] = queue
    .filter((row) => row.error)
    .map((row, index) => ({
      owner: "failure",
      key: `refused:${row.id}`,
      ids: [row.id],
      seq: index + 1,
    }));
  const all = queue.map((row) => row.id);
  const seq = holds.length + 1;
  const paused = session.queueStatus !== "active" && !pausedForRowErrors(session);
  if (
    (session.usageLimit && !session.usageLimit.queueWasPaused) ||
    // The app paused it to move the chat to another account.
    (paused && pausedByMove)
  ) {
    holds.push({ owner: "failure", key: "failure", ids: all, seq });
  } else if (paused) {
    holds.push({ owner: "user", key: "user", ids: all, seq });
  } else {
    const free = queue.filter((row) => !row.error).map((row) => row.id);
    if (free.length) {
      holds.push({ owner: "quit", key: "quit", ids: free, seq });
    }
  }
  return holds;
}

/**
 * The chat's runtime, made from the queue the window kept while it ran the
 * chat itself. Unlike a restart, that queue is live: the row being edited
 * stays locked, a handoff's hold stays, and the rest goes on by itself.
 * `release` is false when the caller's own message is about to start a turn,
 * which the queue then follows.
 */
export function adoptWindowQueue(
  session: Session,
  hooks: () => AppTurnHooks,
  release = true,
): SessionRuntime {
  const existing = runtimes.get(session.id);
  if (existing) {
    return existing;
  }
  const runtime = ensureRuntime(session, hooks);
  const editing = session.editingQueuedMessageId;
  if (editing !== undefined && runtime.snapshot().queue.some((m) => m.id === editing)) {
    runtime.dispatch({ type: "queue.editing", id: editing });
  }
  for (const hold of session.queueHolds ?? []) {
    if (
      (hold.owner === "handoff" || hold.owner === "continue") &&
      !runtime.snapshot().holds.some((h) => h.owner === hold.owner && h.key === hold.key)
    ) {
      runtime.dispatch({ type: "queue.hold", owner: hold.owner, key: hold.key });
    }
  }
  // Only a queue that was running goes on: one a restart holds for Continue
  // stays held, whichever button made the runtime.
  if (release && session.queueStatus === "active") {
    runtime.dispatch({ type: "queue.release", owner: "quit" });
  }
  return runtime;
}

/**
 * The session's runtime, created on first use. Restores the state saved
 * before the last quit; without one, a queue restored by the session store
 * is adopted (paused, as the store restores it).
 */
export function ensureRuntime(session: Session, hooks: () => AppTurnHooks): SessionRuntime {
  const existing = runtimes.get(session.id);
  if (existing) {
    return existing;
  }
  const sessionId = session.id;
  const initialHooks = hooks();
  const saved = loadRuntimeState(sessionId);
  const pending = pendingComposerSwitch(session);
  const tag: { harness: string; account?: string } = saved?.madeFor
    ? saved.madeFor
    : saved && pending
      ? { harness: pending.from, account: pending.fromProviderAccountId }
      : { harness: session.harness, account: session.providerAccountId };
  let retired = false;
  const markRetired = () => {
    retired = true;
  };
  const restore: PersistedRuntime | undefined =
    saved ??
    (session.queuedMessages?.length
      ? {
          sessionId,
          phase: "idle",
          queue: session.queuedMessages,
          queuePaused: session.queueStatus !== "active",
          holds: windowHolds(session, !!initialHooks.queuePausedByMove?.(sessionId)),
          // The session store already judged this queue's age.
          savedAt: Date.now(),
        }
      : undefined);
  let previous: RuntimeSnapshot | undefined;
  const compact =
    initialHooks.compactTurn &&
    hasRuntimeSlot(session.harness, "compactContext");
  const watch =
    initialHooks.watchSession && hasRuntimeSlot(session.harness, "watchSession");
  const stopJob = initialHooks.stopJob && hasRuntimeSlot(session.harness, "stopJob");
  const abilities = runtimeAbilities(session.harness);
  // Stop for an agent that is killed at once: the kill follows the interrupt,
  // and whoever checkpoints the stopped turn waits for it through `killed`.
  let killSent: (() => void) | undefined;
  // Once the chat has left, a stop still under way is this agent's alone.
  const only = () => (retired ? (tag.harness as Session["harness"]) : undefined);
  const cancel = (): Promise<void> => {
    if (abilities?.stop !== "kill") {
      const agent = only();
      return agent
        ? hooks().cancelTurn(sessionId, undefined, agent)
        : hooks().cancelTurn(sessionId);
    }
    killSent?.();
    const killed = new Promise<void>((resolve) => {
      // A kill that never comes must not hold the checkpoint for ever.
      const timer = setTimeout(resolve, KILL_WAIT_MS);
      killSent = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    return hooks().cancelTurn(sessionId, killed, only());
  };
  const kill = async (): Promise<void> => {
    try {
      await hooks().killTurn(sessionId, only());
    } finally {
      killSent?.();
      killSent = undefined;
    }
  };
  const runtime = createSessionRuntime({
    sessionId,
    restore,
    abilities,
    providerLabel:
      session.harness === "claude"
        ? "Claude"
        : session.harness === "codex"
          ? "Codex"
          : harnessTitle(session.harness),
    port: {
      start: (request, sink) => hooks().startTurn(sessionId, request, sink),
      ...(compact
        ? { compact: (sink: TurnSink) => hooks().compactTurn!(sessionId, sink) }
        : {}),
      // A follow-up the old agent takes after the chat left shows nothing:
      // the chat already took its row for the new agent.
      steer: (message, guard) =>
        retired
          ? Promise.reject(new TurnNotReadyError("The chat moved to another agent"))
          : hooks().steerTurn(sessionId, message, {
              preparing: () => guard.preparing(),
              beginDelivery: () => !retired && guard.beginDelivery(),
              waiting: () => !retired && guard.waiting(),
            }),
      cancel,
      kill: () => stopAndWaitForSessionExit(sessionId, kill),
      respondApproval: (requestId, decision) => hooks().respondApproval(sessionId, requestId, decision),
      respondQuestion: (requestId, reply) => hooks().respondQuestion(sessionId, requestId, reply),
      ...(watch
        ? { watch: (handler) => hooks().watchSession!(sessionId, handler) }
        : {}),
      ...(stopJob
        ? { stopJob: (id) => hooks().stopJob!(sessionId, id) }
        : {}),
    },
    onEvent: (event) => {
      if (!retired) {
        hooks().event?.(sessionId, event);
      }
    },
    // What a retired runtime still holds was taken by the chat: it starts nothing.
    canStart: () => !retired && (hooks().canStart?.(sessionId) ?? true),
    persist: (state) => {
      if (!retired) {
        saveRuntimeState({ ...state, madeFor: tag });
      }
    },
    log: (entry) => {
      console.debug(
        `[runtime] ${entry.sessionId.slice(0, 8)} r${entry.revision} ${entry.from} → ${entry.to}: ${entry.reason}`,
      );
    },
  });
  runtimes.set(sessionId, runtime);
  runtimeMadeFor.set(runtime, tag);
  retireRuntimeCallbacks.set(runtime, markRetired);
  runtime.subscribe((snapshot) => {
    if (retired) {
      return;
    }
    const before = previous;
    previous = snapshot;
    hooks().changed(sessionId, snapshot, before);
    if (
      !before || runtimeWorks(before) !== runtimeWorks(snapshot) ||
      runtimeWorksUnattended(before) !== runtimeWorksUnattended(snapshot)
    ) {
      workChanged();
    }
  });
  previous = runtime.snapshot();
  registryChanged();
  // Draw the restored state (queue, "Interrupted") before the first change.
  if (!retired) {
    hooks().changed(sessionId, previous, undefined);
  }
  return runtime;
}

/**
 * Take the chat's runtime out of the registry at once: the chat moved to another agent, whose runtime takes its place.
 * What it saved goes. It tells nobody of later changes, saves nothing, and is disposed once its own turn is down.
 * Resolves when that turn is down and a kill its stop fell back to has landed (at once when idle or when there is no runtime).
 */
export function retireRuntime(sessionId: string): Promise<void> {
  const runtime = runtimes.get(sessionId);
  if (!runtime) {
    return Promise.resolve();
  }
  retireRuntimeCallbacks.get(runtime)?.();
  runtimes.delete(sessionId);
  removeRuntimeState(sessionId);
  registryChanged();
  // Idle is not enough after a stop fallback: its kill has to land too.
  return runtimeIdle(runtime)
    .then(() => runtime.stopped())
    // A kill that failed is reported; the runtime goes all the same.
    .catch((error) => {
      report(error, "sessionRuntime.retire");
    })
    .then(() => runtime.dispose())
    .catch((error) => {
      report(error, "sessionRuntime.retire");
    });
}

/** Drop the runtime (session deleted or closed). Saved state goes too when `forget`. */
export async function disposeRuntime(sessionId: string, forget: boolean): Promise<void> {
  const runtime = runtimes.get(sessionId);
  runtimes.delete(sessionId);
  if (forget) {
    removeRuntimeState(sessionId);
  }
  if (runtime) {
    registryChanged();
    for (const done of [...(idleWaiters.get(runtime) ?? [])]) {
      done();
    }
    await runtime.dispose();
  }
}

const idleWaiters = new Map<SessionRuntime, Set<() => void>>();

/** Resolves once the runtime has no turn in flight, or once it is dropped
 * (a dropped runtime stops listening, so its idle change may never come). */
export function runtimeIdle(runtime: SessionRuntime): Promise<void> {
  return new Promise((resolve) => {
    if (!BUSY_PHASES.has(runtime.snapshot().phase)) {
      resolve();
      return;
    }
    const waiters = idleWaiters.get(runtime) ?? new Set<() => void>();
    idleWaiters.set(runtime, waiters);
    let stop = () => {};
    const done = () => {
      stop();
      waiters.delete(done);
      if (!waiters.size) {
        idleWaiters.delete(runtime);
      }
      resolve();
    };
    waiters.add(done);
    stop = runtime.subscribe((snapshot) => {
      if (!BUSY_PHASES.has(snapshot.phase)) {
        done();
      }
    });
  });
}

/** Test seam. */
export function resetRuntimes(): void {
  runtimes.clear();
  registryChanged();
}

function sameQueue(a: readonly QueuedMessage[] | undefined, b: readonly QueuedMessage[]): boolean {
  const left = a ?? [];
  return left.length === b.length && left.every((message, index) => message === b[index]);
}

/**
 * The runtime's turn and queue fields, written onto the session the UI draws.
 * Returns the same object when nothing visible changed.
 */
export function projectRuntime(session: Session, snapshot: RuntimeSnapshot): Session {
  const busy = BUSY_PHASES.has(snapshot.phase);
  const runtimeBusy = busy || !!snapshot.stopUnconfirmed;
  const turnReady = snapshot.phase === "running" && !snapshot.compacting;
  const queue = snapshot.visibleQueue ?? snapshot.queue;
  const queued = queue.length > 0;
  const hasJobs = snapshot.jobs.length > 0;
  const queueStatus = queued ? (snapshot.queuePaused ? "paused" : "active") : undefined;
  // The row being sent, when there is one. A follow-up sent straight into the
  // turn has no row, only a bubble (a Mono marks it pending by this id); the
  // Operator's guidance has neither, so its id marks nothing.
  const sending =
    snapshot.steeringIds.find((id) => queue.some((m) => m.id === id)) ?? snapshot.steeringIds[0];
  if (
    !!session.busy === busy &&
    !!session.runtimeBusy === runtimeBusy &&
    !!session.turnReady === turnReady &&
    sameQueue(session.queuedMessages, queue) &&
    sameJobs(session.jobs, snapshot.jobs) &&
    session.queueStatus === queueStatus &&
    session.editingQueuedMessageId === snapshot.editingId &&
    session.sendingQueuedMessageId === sending
  ) {
    return session;
  }
  return {
    ...session,
    busy,
    runtimeBusy: runtimeBusy || undefined,
    turnReady,
    jobs: hasJobs ? [...snapshot.jobs] : undefined,
    queuedMessages: queued ? [...queue] : undefined,
    queueStatus,
    editingQueuedMessageId: snapshot.editingId,
    sendingQueuedMessageId: sending,
  };
}

/** Plain words for the failure notice above the composer, or nothing.
 * A turn cut off by a quit is noted in the transcript instead. */
export function runtimeNotice(snapshot: RuntimeSnapshot): { text: string; retry: boolean } | undefined {
  if (snapshot.phase === "failed" && snapshot.failure) {
    return { text: snapshot.failure.message, retry: !isProviderTurn(snapshot.turn) };
  }
  return undefined;
}
