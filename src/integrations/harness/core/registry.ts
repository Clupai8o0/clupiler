import type {
  AddedHarness,
  Block,
  HarnessId,
  RuntimeMode,
  TaskListMeta,
  TurnIntent,
} from "../../../features/sessions/model/session";
import { RUNTIME_MODES } from "../../../features/sessions/model/session";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { hasHeadlessChildBackend, pidForSession, stopAndWaitForSessionExit, transferProviderSession } from "./child";
import { allowStarts, refuseStarts, setStartFirst } from "./childStarts";
import { abortTextPromptRace, btwTextCancelled } from "./abortTextPrompt";
import { isAsleep, markAsleep, markAwake } from "./asleep";
import { isAddedHarness } from "../../../features/sessions/model/addedAgents";
import { checkProjectWall, projectWallLimits } from "./projectWall";
import { TurnNotReadyError } from "./types";
import type { GeneratedSessionTitle } from "../../../features/sessions/model/sessionTitle";
import type { PrContent } from "../../../features/source-control/model/gitText";
import { hasLiveCatalog, modelsFor } from "../../../features/sessions/model/models";
import { catalogFresh } from "../../../features/sessions/model/catalogCache";
import type { UserQuestionReply } from "../../../features/sessions/model/userQuestion";
import type { NativeCommandProvider } from "./nativeCommands";
import type {
  ApplySettingsResult,
  ApprovalDecision,
  CompactContextInput,
  HarnessEvent,
  HarnessSessionInput,
  ProviderSessionWatcher,
  RewindLastTurnInput,
  RewindLastTurnResult,
  SendTurnInput,
  SteerTurnInput,
} from "./types";

export type TitleInput = {
  sessionId: string;
  cwd: string;
  message: string;
  /** The session's own model, for harnesses with no small model of their own. */
  model?: string;
  providerAccountId?: string;
};

/** One-shot, isolated text generation shared by titles and side questions. */
export type TextPromptInput = {
  /** Only for a prompt that uses the chat's own process. A side thread has its own id. */
  sessionId?: string;
  cwd: string;
  providerAccountId?: string;
  model?: string;
  modelSettings?: Record<string, string>;
  /** Codex defaults to unsaved threads; false allows resumable side questions. */
  ephemeral?: boolean;
  codexStore?: "mono";
  threadId?: string;
  onThreadId?: (threadId: string) => void;
  intent?: TurnIntent;
  prompt: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: HarnessEvent) => void;
};

/**
 * Lifecycle contract for a live harness adapter.
 * App.tsx dispatches through the registry instead of harness-specific branches.
 */
export type HarnessAdapter = {
  id: HarnessId;
  /** True when this adapter can run live turns. */
  live: boolean;
  /** False when the harness cannot accept a follow-up while a turn is running. Default: same as live. */
  canSteer?: boolean;
  commands?: NativeCommandProvider;
  sendTurn(input: SendTurnInput): Promise<void>;
  /** Trigger provider-owned compaction outside Clupiler's normal user-turn path. */
  compactContext?(input: CompactContextInput): Promise<void>;
  /** Rewind provider state so the last user turn can be replaced. */
  rewindLastTurn?(input: RewindLastTurnInput): Promise<RewindLastTurnResult>;
  steerTurn(input: SteerTurnInput): Promise<void>;
  /**
   * `heldBack`: the registry still holds the turn and stops it by itself, so
   * the provider will never see it. Unset or false: the turn is with the
   * provider, or the app has not sent it yet.
   */
  cancelTurn(sessionId: string, options?: { heldBack?: boolean }): Promise<void>;
  /** The app starts a new message: a Stop kept for one it never sent is dropped. */
  forgetEarlyStop?(sessionId: string): void;
  respondApproval(
    sessionId: string,
    requestId: number,
    decision: ApprovalDecision,
  ): void;
  /** A promise resolves `false` when the answer did not reach the provider
   * and the question is still open to answer again. */
  respondQuestion?(
    sessionId: string,
    requestId: number,
    reply: UserQuestionReply,
  ): void | Promise<boolean>;
  /** Keep a timed question open once the user starts answering it. */
  keepQuestionOpen?(sessionId: string, requestId: number): void;
  /** Kill the child but keep resume state for later rebind. */
  stopSession(sessionId: string): Promise<void>;
  /** Slot 2: subscribe to provider-started turns and job changes. Returns unsubscribe. */
  watchSession?(sessionId: string, watcher: ProviderSessionWatcher): () => void;
  /** Slot 2: stop one background job; the turn and other jobs carry on. */
  stopJob?(sessionId: string, jobId: string): Promise<void>;
  /** Slot 2: a turn or a job is running, so the idle park must wait. */
  hasLiveWork?(sessionId: string): boolean;
  /** Slot 2: apply model, effort, fast, thinking or permission changes to the
   * running process without a restart. Without it, changes restart on send. */
  applySettings?(input: HarnessSessionInput): Promise<ApplySettingsResult>;
  /** Drop resume state and kill the child (delete, harness switch, idle detach). */
  forgetSession(sessionId: string): Promise<void>;
  /** Seed resume state from a restored Clupiler session. */
  bindSession(
    threadId: string,
    providerSessionId: string,
    cwd: string,
    providerAccountId?: string,
  ): void;
  /** Seed provider task state from a restored session's persisted panels. */
  restoreTaskLists?(threadId: string, lists: TaskListMeta[]): void;
  /** Refresh the model catalog overlay when supported. */
  refreshCatalog?(): Promise<void>;
  /** Optional LLM tab title for the first turn. */
  generateTitle?(input: TitleInput): Promise<GeneratedSessionTitle | null>;
  /** Optional LLM commit message from staged changes. */
  generateCommitMessage?(
    cwd: string,
    signal?: AbortSignal,
    paths?: readonly string[],
    model?: string,
  ): Promise<string>;
  /** Optional LLM pull request title/body from branch diff context. */
  generatePrContent?(
    cwd: string,
    model?: string,
  ): Promise<(PrContent & { base: string; head: string }) | null>;
  /** Optional LLM branch name from a user message. */
  generateBranchName?(cwd: string, message: string, model?: string): Promise<string | null>;
  /** Optional warmup for text-generation backends. */
  warmupText?(cwd: string): Promise<void>;
  /** Run an isolated, read-only prompt without mutating the main session. */
  runTextPrompt?(input: TextPromptInput): Promise<string>;
  /** Stop an isolated text-generation backend. */
  stopTextPrompt?(): Promise<void>;
};

const adapters = new Map<HarnessId, HarnessAdapter>();
const catalogPending = new Map<HarnessId, Promise<void>>();
const catalogFailures = new Map<HarnessId, number>();
const CATALOG_RETRY_MS = 10 * 60_000;

/**
 * After a turn settles, keep the child warm for follow-ups, then park it.
 * Resume state stays, so the next prompt respawns instead of starting over.
 */
export const HARNESS_IDLE_PARK_MS = 3 * 60_000;

/**
 * Each warm child is a CLI process of a few hundred MB, plus its MCP servers.
 * Past `limit` idle ones, the least recently settled is parked early, never
 * one `keep` claims (the conversation on screen) unless the limit is zero.
 * Running turns are not idle, so they never count.
 */
export type HarnessIdleParkPolicy = {
  limit: () => number;
  keep: (sessionId: string) => boolean;
};

let idleParkPolicy: HarnessIdleParkPolicy = {
  limit: () => Number.POSITIVE_INFINITY,
  keep: () => false,
};
let idleLimitCheck: ReturnType<typeof setTimeout> | undefined;

/** Map order is settle order: the first entry has been idle longest. */
const idleParkTimers = new Map<
  string,
  { harness: HarnessId; timer: ReturnType<typeof setTimeout> }
>();
const sessionOperationTails = new Map<string, Promise<void>>();
const sessionSteerTails = new Map<string, Promise<void>>();
const activeTurnSessions = new Set<string>();
const sleeping = new Set<string>();
const parking = new Map<string, { harness: HarnessId; done: Promise<boolean> }>();
const pendingStops = new Set<string>();
const pendingSettings = new Map<string, number>();
const parkWhenDone = new Map<string, () => void>();

/** The send or compaction each chat is on, from before its checks until it ends. */
type TurnStart = Pick<HarnessSessionInput, "sessionId" | "cwd" | "runtimeMode"> & {
  harness: HarnessId;
  onHeldBack?: () => void;
};
type SessionTurn = TurnStart & { stopped: boolean; handedOver?: boolean; refused?: boolean };
const sessionTurns = new Map<string, SessionTurn>();
const queuedTurns = new Set<SessionTurn>();

/** Lets a Stop land while a turn is still being checked and has no child to stop. */
function queueSessionTurn(
  { sessionId, cwd, harness, runtimeMode, onHeldBack }: TurnStart,
  run: (turn: SessionTurn) => Promise<void>,
): Promise<void> {
  const turn: SessionTurn = { stopped: false, sessionId, cwd, harness, runtimeMode, onHeldBack };
  queuedTurns.add(turn);
  // Stop can arrive before the first queued callback. Never replace a turn
  // already running with one waiting behind it.
  if (!sessionTurns.has(sessionId)) sessionTurns.set(sessionId, turn);
  return queueSessionOperation(sessionId, async () => {
    sessionTurns.set(sessionId, turn);
    try {
      if (!turn.stopped) await run(turn);
    } finally {
      queuedTurns.delete(turn);
      sessionTurns.delete(sessionId);
      allowStarts(sessionId);
    }
  });
}

function stopStartingTurn(sessionId: string): void {
  const turn = sessionTurns.get(sessionId);
  if (turn && !turn.stopped) {
    turn.stopped = true;
    // Give unsent notes back before the next queued message starts.
    turn.onHeldBack?.();
  }
}

export function stoppedTurnSettling(sessionId: string): boolean {
  return sessionTurns.get(sessionId)?.stopped === true;
}

function queueSessionOperation<T>(
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = sessionOperationTails.get(sessionId) ?? Promise.resolve();
  const current = previous.then(operation);
  return trackOperation(sessionOperationTails, sessionId, current);
}

// Clear the queue before the caller can ask to sleep a just-finished turn.
function trackOperation<T>(
  tails: Map<string, Promise<void>>,
  sessionId: string,
  current: Promise<T>,
): Promise<T> {
  const finished = () => {
    if (tails.get(sessionId) === settled) {
      tails.delete(sessionId);
    }
  };
  const settled = current.then(finished, finished);
  tails.set(sessionId, settled);
  return current;
}

function queueSteerOperation<T>(
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previousSteer = sessionSteerTails.get(sessionId) ?? Promise.resolve();
  // A live turn must remain steerable while its long-running send is pending.
  // Other provider-state operations still form a barrier for the steer.
  const barrier = activeTurnSessions.has(sessionId)
    ? Promise.resolve()
    : (sessionOperationTails.get(sessionId) ?? Promise.resolve());
  const current = Promise.all([
    previousSteer.catch(() => undefined),
    barrier.catch(() => undefined),
  ]).then(operation);
  return trackOperation(sessionSteerTails, sessionId, current);
}

function cancelIdlePark(sessionId: string): void {
  const idle = idleParkTimers.get(sessionId);
  if (idle) clearTimeout(idle.timer);
  idleParkTimers.delete(sessionId);
}

// A turn can finish after Stop or Forget. Only its own live agent can go idle.
function parkAfterTurn(harness: HarnessId, sessionId: string): () => void {
  cancelIdlePark(sessionId);
  const park = () => {
    if (parkWhenDone.get(sessionId) === park) {
      parkWhenDone.delete(sessionId);
      scheduleIdlePark(harness, sessionId);
    }
  };
  parkWhenDone.set(sessionId, park);
  return park;
}

function scheduleIdlePark(harness: HarnessId, sessionId: string, retry = false): void {
  cancelIdlePark(sessionId);
  idleParkTimers.set(sessionId, {
    harness,
    timer: setTimeout(() => {
      if (!parkIdleHarnessSession(sessionId)) {
        scheduleIdlePark(harness, sessionId);
      }
    }, HARNESS_IDLE_PARK_MS),
  });
  // Checked once the settling operation has left the queue, so a session
  // with a follow-up already queued is told apart from the one finishing.
  if (!retry && idleLimitCheck === undefined) {
    idleLimitCheck = setTimeout(enforceHarnessIdleLimit, 0);
  }
}

export function configureHarnessIdlePark(policy: HarnessIdleParkPolicy) {
  idleParkPolicy = policy;
  setStartFirst((sessionId) => policy.keep(sessionId));
}

/** A restored chat can have a transcript but no process in this window. */
export function hasWarmHarnessSession(harness: HarnessId, sessionId: string): boolean {
  return idleParkTimers.get(sessionId)?.harness === harness;
}

/** Stop a warm child once, keeping the provider binding for the next prompt. */
export function parkIdleHarnessSession(sessionId: string): boolean {
  const idle = idleParkTimers.get(sessionId);
  if (!idle) {
    return false;
  }
  const stopping = startSleep(idle.harness, sessionId);
  if (!stopping) {
    return false;
  }
  parking.set(sessionId, { harness: idle.harness, done: stopping });
  const clear = () => {
    if (parking.get(sessionId)?.done === stopping) {
      parking.delete(sessionId);
    }
  };
  void stopping.then(clear, clear);
  return true;
}

/** Park the longest-idle children past the limit; also run when it drops. */
export function enforceHarnessIdleLimit(): void {
  clearTimeout(idleLimitCheck);
  idleLimitCheck = undefined;
  const limit = Math.max(0, idleParkPolicy.limit());
  let excess = idleParkTimers.size - limit;
  for (const sessionId of [...idleParkTimers.keys()]) {
    if (excess <= 0) return;
    if (limit > 0 && idleParkPolicy.keep(sessionId)) continue;
    if (parkIdleHarnessSession(sessionId)) excess -= 1;
  }
}

/** Test seam. */
export function resetHarnessIdlePark(): void {
  setStartFirst(null);
  for (const { timer } of idleParkTimers.values()) clearTimeout(timer);
  idleParkTimers.clear();
  clearTimeout(idleLimitCheck);
  idleLimitCheck = undefined;
  idleParkPolicy = {
    limit: () => Number.POSITIVE_INFINITY,
    keep: () => false,
  };
}

export function registerHarness(adapter: HarnessAdapter): void {
  adapters.set(adapter.id, adapter);
  catalogFailures.delete(adapter.id);
}

let addedAdapter: ((id: AddedHarness) => HarnessAdapter) | undefined;

/** One adapter runs every added agent. It is made when a chat first needs it,
 * since saved chats are restored before the list of agents is read. */
export function registerAddedHarnesses(make: (id: AddedHarness) => HarnessAdapter): void {
  addedAdapter = make;
}

export function getHarness(id: HarnessId): HarnessAdapter | undefined {
  const known = adapters.get(id);
  if (known || !addedAdapter || !isAddedHarness(id)) {
    return known;
  }
  const adapter = addedAdapter(id);
  adapters.set(id, adapter);
  return adapter;
}

export function requireHarness(id: HarnessId): HarnessAdapter {
  const adapter = getHarness(id);
  if (!adapter) {
    throw new Error(`No harness adapter registered for "${id}"`);
  }
  return adapter;
}

export function isLiveHarness(id: HarnessId): boolean {
  return getHarness(id)?.live === true;
}

export function listHarnesses(): HarnessAdapter[] {
  return [...adapters.values()];
}

const ACCESS_CHANGED = "Access changed. Send the message again.";

function limitAccess(original: RuntimeMode, latest?: RuntimeMode): RuntimeMode {
  return latest && RUNTIME_MODES.indexOf(latest) < RUNTIME_MODES.indexOf(original) ? latest : original;
}

export function sendHarnessTurn(
  input: SendTurnInput & TurnStart,
  latestMode?: () => RuntimeMode | undefined,
) {
  return queueSessionTurn(input, async (turn) => {
    if (input.signal?.aborted) return;
    const adapter = requireHarness(input.harness);
    if (!adapter.live) {
      throw new Error(`${input.harness} is not connected yet`);
    }
    await checkProjectWall(input.harness, input.cwd, input.sessionId);
    if (turn.stopped || input.signal?.aborted) return;
    // An edited message can have waited for Sleep and a rewind before it got here.
    turn.runtimeMode = limitAccess(turn.runtimeMode, latestMode?.());
    // Sandboxed Codex needs an explicit operator grant, even on a queued turn.
    const allowApp = () => input.appAccess === true &&
      (input.harness !== "codex" || turn.runtimeMode === "full-access" || input.controlsAgents === true);
    const appAccess = allowApp();
    const controlled = typeof isTauri === "function" && isTauri();
    if (controlled) {
      await invoke("control_authorize_turn", {
        sessionId: input.sessionId,
        cwd: input.cwd,
        appAccess,
      });
    }
    // A missing acknowledgement from the previous turn cannot serialize
    // this turn's steers behind a promise that may never settle.
    sessionSteerTails.delete(input.sessionId);
    activeTurnSessions.add(input.sessionId);
    const park = parkAfterTurn(input.harness, input.sessionId);
    try {
      if (turn.stopped) return;
      if (appAccess && !allowApp()) {
        parkWhenDone.delete(input.sessionId);
        throw new Error(ACCESS_CHANGED);
      }
      turn.handedOver = true;
      wakeSession(input.sessionId);
      // A helper the agent could not start does not undo a turn that finished.
      let completed = false;
      // The agent ends a start taken out of the line as a stop. The person did not stop it.
      // Only a caller that watches the result gets a watcher: an agent reads one as
      // "the caller owns the wait after Stop" and gives up its own.
      const watch = input.onTurnResult;
      const onTurnResult: SendTurnInput["onTurnResult"] = watch && ((result) => {
        completed = result.status === "completed";
        watch(turn.refused && !completed ? { status: "failed", error: ACCESS_CHANGED } : result);
      });
      try {
        await adapter.sendTurn({
          ...input,
          appAccess,
          runtimeMode: turn.runtimeMode,
          onAccepted: () => {
            turn.onHeldBack = undefined;
            input.onEvent({ type: "turn.ready" });
            input.onAccepted?.();
          },
          onTurnResult,
        });
      } catch (error) {
        if (!turn.refused || completed) {
          throw error;
        }
      }
      if (turn.refused && !completed) {
        throw new Error(ACCESS_CHANGED);
      }
    } finally {
      activeTurnSessions.delete(input.sessionId);
      if (controlled)
        await invoke("control_turn_finished", { sessionId: input.sessionId });
      park();
    }
  });
}

export function canCompactHarnessContext(id: HarnessId): boolean {
  const adapter = getHarness(id);
  return adapter?.live === true && adapter.compactContext != null;
}

export function compactHarnessContext(
  input: CompactContextInput & { harness: HarnessId },
): Promise<void> {
  return queueSessionTurn(input, async (turn) => {
    if (input.canStart?.() === false) return;
    const adapter = requireHarness(input.harness);
    if (!adapter.live) {
      throw new Error(`${input.harness} is not connected yet`);
    }
    if (!adapter.compactContext) {
      throw new Error(`${input.harness} does not support manual compaction`);
    }
    await checkProjectWall(input.harness, input.cwd, input.sessionId);
    if (turn.stopped) return;
    const park = parkAfterTurn(input.harness, input.sessionId);
    turn.handedOver = true;
    try {
      wakeSession(input.sessionId);
      await adapter.compactContext({ ...input, runtimeMode: turn.runtimeMode });
    } finally {
      park();
    }
  });
}

export function canSteerHarness(id: HarnessId): boolean {
  const adapter = getHarness(id);
  if (!adapter?.live) return false;
  return adapter.canSteer !== false;
}

export function canRewindHarnessLastTurn(id: HarnessId): boolean {
  const adapter = getHarness(id);
  return adapter?.live === true && adapter.rewindLastTurn != null;
}

export function rewindHarnessLastTurn(
  input: RewindLastTurnInput & { harness: HarnessId },
  latestMode?: () => RuntimeMode | undefined,
): Promise<RewindLastTurnResult> {
  return queueSessionOperation(input.sessionId, async () => {
    // Stop may have cancelled the edit while the old agent was shutting down.
    if (input.canStart?.() === false) {
      throw new Error("The edit was cancelled.");
    }
    const adapter = requireHarness(input.harness);
    if (!adapter.rewindLastTurn) {
      throw new Error(
        `${input.harness} does not support editing the last message`,
      );
    }
    const park = parkAfterTurn(input.harness, input.sessionId);
    try {
      wakeSession(input.sessionId);
      return await adapter.rewindLastTurn({
        ...input,
        runtimeMode: limitAccess(input.runtimeMode, latestMode?.()),
      });
    } finally {
      park();
    }
  });
}

export function steerHarnessTurn(
  input: SteerTurnInput & { harness: HarnessId },
  canSend?: () => boolean,
): Promise<void> {
  return queueSteerOperation(input.sessionId, async () => {
    if (canSend && !canSend()) throw new TurnNotReadyError("The original turn has ended");
    const adapter = requireHarness(input.harness);
    if (!adapter.live) {
      throw new Error(`${input.harness} is not connected yet`);
    }
    const turn = sessionTurns.get(input.sessionId);
    await checkProjectWall(input.harness, input.cwd, input.sessionId);
    // The turn this message was for can end during the check, and the next one start.
    if (sessionTurns.get(input.sessionId) !== turn || turn?.stopped || (canSend && !canSend())) {
      throw new TurnNotReadyError("The original turn has ended");
    }
    cancelIdlePark(input.sessionId);
    wakeSession(input.sessionId);
    await adapter.steerTurn(input);
  });
}

export async function cancelHarnessTurn(
  harness: HarnessId,
  sessionId: string,
): Promise<void> {
  const adapter = getHarness(harness);
  if (!adapter?.live) return;
  const turn = sessionTurns.get(sessionId);
  stopStartingTurn(sessionId);
  const park = parkAfterTurn(harness, sessionId);
  try {
    await adapter.cancelTurn(sessionId, { heldBack: !!turn && !turn.handedOver });
  } finally {
    park();
  }
}

/** The app drops a message it was still preparing when Stop came. An agent that keeps
 * that Stop for the message would stop the next one with it. */
export function forgetHarnessEarlyStop(harness: HarnessId, sessionId: string): void {
  getHarness(harness)?.forgetEarlyStop?.(sessionId);
}

export function watchHarnessSession(harness: HarnessId, sessionId: string, watcher: ProviderSessionWatcher): () => void {
  const adapter = getHarness(harness);
  if (!adapter?.watchSession) { return () => undefined; }
  let park: (() => void) | undefined;
  return adapter.watchSession(sessionId, {
    jobs: (jobs) => watcher.jobs(jobs),
    turnStarted: (origin) => {
      park = parkAfterTurn(harness, sessionId);
      clearSleep(sessionId);
      return watcher.turnStarted(origin);
    },
    turnEnded: (result) => {
      try { watcher.turnEnded(result); }
      finally { park?.(); }
    },
  });
}

export async function stopHarnessJob(harness: HarnessId, sessionId: string, jobId: string): Promise<void> {
  await getHarness(harness)?.stopJob?.(sessionId, jobId);
}

export async function applyHarnessSettings(input: HarnessSessionInput & { harness: HarnessId }): Promise<ApplySettingsResult> {
  const adapter = requireHarness(input.harness);
  // Access can be withdrawn while Sleep finishes. Never widen a queued turn's own limits.
  for (const turn of queuedTurns) {
    if (!turn.handedOver && turn.sessionId === input.sessionId && turn.harness === input.harness) {
      turn.runtimeMode = limitAccess(turn.runtimeMode, input.runtimeMode);
    }
  }
  // A handed-over turn's agent can still be looking for its program or waiting
  // for a start place. It would start with the access the message was sent with,
  // so the message is given back. An agent that is already running keeps its turn.
  const current = sessionTurns.get(input.sessionId);
  if (current?.handedOver && current.harness === input.harness &&
    limitAccess(current.runtimeMode, input.runtimeMode) !== current.runtimeMode) {
    refuseStarts(input.sessionId, () => { current.refused = true; });
  }
  if (adapter.applySettings) {
    const apply = () => {
      // Claude only updates an existing process. A sleeping one takes settings on send.
      if (input.harness !== "claude") {
        wakeSession(input.sessionId);
      }
      return adapter.applySettings!(input);
    };
    // A live turn needs changes now. They can finish after the turn itself.
    const { sessionId } = input;
    // Claude serializes its own live changes. Queuing one behind a send could
    // replay old access after a newer change made during that send.
    if (input.harness === "claude" && (sleeping.has(sessionId) || pendingStops.has(sessionId))) {
      return { status: "deferred", reason: "Settings apply on the next message." };
    }
    if (input.harness !== "claude" && (!sessionTurns.has(sessionId) || pendingStops.has(sessionId))) {
      return queueSessionOperation(sessionId, apply);
    }
    pendingSettings.set(sessionId, (pendingSettings.get(sessionId) ?? 0) + 1);
    try {
      return await apply();
    } finally {
      const left = (pendingSettings.get(sessionId) ?? 1) - 1;
      if (left) {
        pendingSettings.set(sessionId, left);
      } else {
        pendingSettings.delete(sessionId);
      }
    }
  }
  if (activeTurnSessions.has(input.sessionId) || adapter.hasLiveWork?.(input.sessionId)) {
    return { status: "deferred", reason: "Settings apply when the active work ends" };
  }
  return { status: "applied" };
}

/** An answer or a go-ahead reaches the agent too. If the project became a client's
 * since the turn began, the turn stops instead. */
async function mayAnswer(harness: HarnessId, sessionId: string): Promise<boolean> {
  const turn = sessionTurns.get(sessionId);
  // The turn this answer was for can end during the check, and the next one
  // can ask under the same number.
  const current = () => sessionTurns.get(sessionId) === turn && !turn?.stopped;
  try {
    await checkProjectWall(harness, turn?.cwd ?? "", sessionId);
    return current();
  } catch (error) {
    console.warn("[monocode] answer kept from the agent", error);
    if (current()) {
      await cancelHarnessTurn(harness, sessionId).catch(() => undefined);
    }
    return false;
  }
}

export function respondHarnessApproval(
  harness: HarnessId,
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
): void {
  const respond = () => getHarness(harness)?.respondApproval(sessionId, requestId, decision);
  if (decision === "deny" || !projectWallLimits(harness)) {
    respond();
    return;
  }
  void mayAnswer(harness, sessionId).then((may) => {
    if (may) {
      respond();
    }
  });
}

export function respondHarnessQuestion(
  harness: HarnessId,
  sessionId: string,
  requestId: number,
  reply: UserQuestionReply,
): void | Promise<boolean> {
  const respond = () => getHarness(harness)?.respondQuestion?.(sessionId, requestId, reply);
  if (reply.kind === "skipped" || !projectWallLimits(harness)) {
    return respond();
  }
  return mayAnswer(harness, sessionId).then(async (may) => may && (await respond()) !== false);
}

export function keepHarnessQuestionOpen(
  harness: HarnessId,
  sessionId: string,
  requestId: number,
): void {
  getHarness(harness)?.keepQuestionOpen?.(sessionId, requestId);
}

function clearSleep(sessionId: string): void {
  sleeping.delete(sessionId);
  markAwake(sessionId);
}

function wakeSession(sessionId: string): void {
  // A timed-out stop may still kill by chat id. Don't put a new agent in its way.
  if (pendingStops.has(sessionId)) {
    parkWhenDone.delete(sessionId);
    throw new Error("The agent is still stopping. Try again.");
  }
  clearSleep(sessionId);
}

function startSleep(harness: HarnessId, sessionId: string): Promise<boolean> | undefined {
  const adapter = getHarness(harness);
  if (
    !adapter?.live ||
    pendingStops.has(sessionId) ||
    pendingSettings.has(sessionId) ||
    sessionOperationTails.has(sessionId) ||
    sessionSteerTails.has(sessionId) ||
    adapter.hasLiveWork?.(sessionId)
  ) {
    return undefined;
  }
  const wasWarm = hasWarmHarnessSession(harness, sessionId);
  parkWhenDone.delete(sessionId);
  cancelIdlePark(sessionId);
  if (isAsleep(sessionId)) {
    return Promise.resolve(true);
  }
  // Stop now, before another turn can start. A later send waits for the kill.
  return trackOperation(sessionOperationTails, sessionId, stopForSleep(adapter, sessionId, wasWarm));
}

async function stopForSleep(adapter: HarnessAdapter, sessionId: string, wasWarm: boolean): Promise<boolean> {
  sleeping.add(sessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = async () => {
    pendingStops.add(sessionId);
    try {
      await adapter.stopSession(sessionId);
    } catch (error) {
      // Only retry a refused stop. After a missing exit the process id expires,
      // and stopping again could look successful without confirming anything.
      if (wasWarm && sleeping.has(sessionId)) {
        scheduleIdlePark(adapter.id, sessionId, true);
      }
      throw error;
    } finally {
      pendingStops.delete(sessionId);
    }
  };
  const stopWithTimeout = () => Promise.race([
    stop(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The agent did not stop.")), 10_000);
    }),
  ]);
  try {
    // Neither the background engine nor a shared OpenCode server has a desktop
    // process for this window to confirm and mark asleep.
    if (hasHeadlessChildBackend() || (adapter.id === "opencode" && pidForSession(sessionId) == null)) {
      await stopWithTimeout();
      return true;
    }
    // Some adapters report a failed kill without throwing. Wait for the exit too.
    await stopAndWaitForSessionExit(sessionId, stopWithTimeout);
    // The chat may have been removed while the agent was stopping.
    if (!sleeping.has(sessionId)) {
      return false;
    }
    markAsleep(sessionId);
    return true;
  } finally {
    clearTimeout(timer);
    sleeping.delete(sessionId);
  }
}

export async function sleepHarnessSession(harness: HarnessId, sessionId: string): Promise<boolean> {
  // The idle limit can start the same stop before the chat looks idle.
  const parked = parking.get(sessionId);
  if (parked?.harness === harness) {
    return parked.done;
  }
  return (await startSleep(harness, sessionId)) ?? false;
}

export async function stopHarnessSession(
  harness: HarnessId,
  sessionId: string,
): Promise<void> {
  parkWhenDone.delete(sessionId);
  cancelIdlePark(sessionId);
  clearSleep(sessionId);
  const adapter = getHarness(harness);
  if (!adapter?.live) return;
  await adapter.stopSession(sessionId);
}

export async function forgetHarnessSession(
  harness: HarnessId,
  sessionId: string,
): Promise<void> {
  stopStartingTurn(sessionId);
  parkWhenDone.delete(sessionId);
  cancelIdlePark(sessionId);
  clearSleep(sessionId);
  const adapter = getHarness(harness);
  if (!adapter) return;
  await adapter.forgetSession(sessionId);
}

export function bindHarnessSession(
  harness: HarnessId,
  threadId: string,
  providerSessionId: string,
  cwd: string,
  providerAccountId?: string,
  /** Restored transcript, so the adapter can reseed its task state. */
  blocks?: Block[],
): void {
  const adapter = getHarness(harness);
  adapter?.bindSession(threadId, providerSessionId, cwd, providerAccountId);
  if (!blocks || !adapter?.restoreTaskLists) return;
  const lists = blocks.flatMap((block) =>
    block.role === "tasks" && block.taskList ? [block.taskList] : [],
  );
  if (lists.length > 0) adapter.restoreTaskLists(threadId, lists);
}

/**
 * Continue a provider conversation under another account of the same provider.
 * The old process stops first so its transcript is complete, then the native
 * transcript is copied to the new account and the thread resumes from it.
 * Throws when the transcript cannot be carried, leaving the thread unbound.
 */
export async function transferHarnessSessionAccount(input: {
  harness: "claude" | "codex";
  threadId: string;
  providerSessionId: string;
  cwd: string;
  fromAccountId?: string;
  toAccountId: string;
  blocks?: Block[];
}): Promise<void> {
  await forgetHarnessSession(input.harness, input.threadId);
  await transferProviderSession(
    input.harness,
    input.fromAccountId,
    input.toAccountId,
    input.providerSessionId,
  );
  bindHarnessSession(
    input.harness,
    input.threadId,
    input.providerSessionId,
    input.cwd,
    input.toAccountId,
    input.blocks,
  );
}

/**
 * Probe model lists only for the harnesses the caller actually needs.
 * Boot used to refresh every adapter; that spawned unused CLIs (Pi with
 * extensions can sit at ~1GB) even when the workspace never touched them.
 */
/** `force` re-reads a catalog that already loaded, e.g. after a CLI update. */
export async function refreshHarnessCatalogs(
  ids: Iterable<HarnessId>,
  options?: { force?: boolean },
): Promise<void> {
  const wanted = new Set(ids);
  if (wanted.size === 0) return;
  await Promise.all(
    [...wanted]
      .map(async (id) => {
        const adapter = getHarness(id);
        if (!adapter?.refreshCatalog) return;
        if (!options?.force && hasLiveCatalog(adapter.id) && catalogFresh(adapter.id)) return;
        const inflight = catalogPending.get(adapter.id);
        if (inflight) return inflight;
        const failedAt = catalogFailures.get(adapter.id);
        if (failedAt !== undefined && Date.now() - failedAt < CATALOG_RETRY_MS) return;
        const previousModels = modelsFor(adapter.id);
        const task = Promise.resolve()
          .then(() => adapter.refreshCatalog!())
          .then(() => {
            // Adapters also catch CLI failures internally and resolve without
            // publishing a catalog. Those attempts need the same backoff.
            if (!hasLiveCatalog(adapter.id) || modelsFor(adapter.id) === previousModels) {
              catalogFailures.set(adapter.id, Date.now());
            } else {
              catalogFailures.delete(adapter.id);
            }
          })
          .catch((error: unknown) => {
            catalogFailures.set(adapter.id, Date.now());
            console.debug(`[monocode] ${adapter.id} catalog`, error);
          })
          .finally(() => { catalogPending.delete(adapter.id); });
        catalogPending.set(adapter.id, task);
        await task;
      }),
  );
}

export async function generateHarnessTitle(
  harness: HarnessId,
  input: TitleInput,
): Promise<GeneratedSessionTitle | null> {
  const adapter = getHarness(harness);
  if (!adapter?.generateTitle) return null;
  await checkProjectWall(harness, input.cwd, input.sessionId);
  return adapter.generateTitle(input);
}

export async function generateHarnessCommitMessage(
  harness: HarnessId,
  cwd: string,
  signal?: AbortSignal,
  paths?: readonly string[],
  model?: string,
): Promise<string> {
  const adapter = requireHarness(harness);
  if (!adapter.generateCommitMessage) {
    throw new Error(`${harness} does not support commit message generation`);
  }
  await checkProjectWall(harness, cwd);
  signal?.throwIfAborted();
  return adapter.generateCommitMessage(cwd, signal, paths, model);
}

export async function generateHarnessPrContent(
  harness: HarnessId,
  cwd: string,
  model?: string,
): Promise<(PrContent & { base: string; head: string }) | null> {
  const adapter = getHarness(harness);
  if (!adapter?.generatePrContent) return null;
  await checkProjectWall(harness, cwd);
  return adapter.generatePrContent(cwd, model);
}

export async function generateHarnessBranchName(
  harness: HarnessId,
  cwd: string,
  message: string,
  model?: string,
): Promise<string | null> {
  const adapter = getHarness(harness);
  if (!adapter?.generateBranchName) return null;
  await checkProjectWall(harness, cwd);
  return adapter.generateBranchName(cwd, message, model);
}

export async function warmupHarnessText(
  harness: HarnessId,
  cwd: string,
): Promise<void> {
  await getHarness(harness)?.warmupText?.(cwd);
}

export function canRunHarnessTextPrompt(harness: HarnessId): boolean {
  const adapter = getHarness(harness);
  return adapter?.live === true && adapter.runTextPrompt != null;
}

function stopTextPrompt(adapter: HarnessAdapter): Promise<void> {
  return adapter.stopTextPrompt
    ? adapter.stopTextPrompt().catch(() => undefined)
    : Promise.resolve();
}

const activeTextPromptOwners = new Map<HarnessAdapter, Set<symbol>>();

function beginTextPrompt(adapter: HarnessAdapter): symbol {
  const owner = Symbol("text-prompt");
  const owners = activeTextPromptOwners.get(adapter) ?? new Set<symbol>();
  owners.add(owner);
  activeTextPromptOwners.set(adapter, owners);
  return owner;
}

function finishTextPrompt(
  adapter: HarnessAdapter,
  owner: symbol,
  stopIfLast: boolean,
): void {
  const owners = activeTextPromptOwners.get(adapter);
  if (!owners?.delete(owner)) return;
  if (owners.size > 0) return;
  activeTextPromptOwners.delete(adapter);
  if (stopIfLast) void stopTextPrompt(adapter);
}

export function runHarnessTextPrompt(
  input: TextPromptInput & { harness: HarnessId },
): Promise<string> {
  if (input.sessionId) {
    // Cancel the caller's wait, but keep the chat busy until its agent is done.
    const run = queueSessionOperation(input.sessionId, () => runTextPrompt(input));
    const abort = abortTextPromptRace(input.signal, () => {});
    return abort.promise ? Promise.race([run, abort.promise]).finally(abort.detach) : run;
  }
  return runTextPrompt(input);
}

async function runTextPrompt(
  input: TextPromptInput & { harness: HarnessId },
): Promise<string> {
  const adapter = requireHarness(input.harness);
  if (!adapter.live) {
    throw new Error(`${input.harness} is not connected yet`);
  }
  if (!adapter.runTextPrompt) {
    throw new Error(`${input.harness} does not support isolated text prompts`);
  }

  const signal = input.signal;
  if (signal?.aborted) {
    throw btwTextCancelled();
  }
  await checkProjectWall(input.harness, input.cwd, input.sessionId);
  if (signal?.aborted) {
    throw btwTextCancelled();
  }

  const owner = beginTextPrompt(adapter);
  let run: Promise<string>;
  try {
    const { sessionId } = input;
    if (sessionId) {
      const park = parkAfterTurn(input.harness, sessionId);
      wakeSession(sessionId);
      run = adapter.runTextPrompt(input).finally(park);
    } else {
      run = adapter.runTextPrompt(input);
    }
  } catch (error) {
    finishTextPrompt(adapter, owner, false);
    throw error;
  }
  const abort = abortTextPromptRace(input.sessionId ? undefined : signal, () => {});
  try {
    return await (abort.promise ? Promise.race([run, abort.promise]) : run);
  } finally {
    abort.detach();
    finishTextPrompt(adapter, owner, false);
  }
}

export async function stopHarnessTextPrompts(): Promise<void> {
  await Promise.all([...adapters.values()].map(stopTextPrompt));
}
