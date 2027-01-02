import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { report } from "../../../platform/errors/report";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { gate } from "./childStarts";
import { StartCancelled, StartRefused } from "./startGate";
import type { AddedHarness } from "../../../features/sessions/model/session";
import {
  runtimeProviderBinaryPath,
  type ConfigurableBinaryProvider,
} from "../../../features/providers/model/providerBinaryPaths";

export { setStartFirst, waitingStarts } from "./childStarts";

/** The app reserves this prefix for its own probes, sign-ins and text helpers. */
export function isAppHelperChild(sessionId: string): boolean
{
  return sessionId.startsWith("monocode-") && !sessionId.includes("#");
}

/** Process I/O is supplied by the desktop or a headless host. Provider
 * protocols never need to know which process owns their children. */
export interface ChildBackend {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
}

let backend: ChildBackend | undefined;

export function configureChildBackend(next: ChildBackend): void {
  if (bridge || users)
    throw new Error("Configure the child backend before starting the bridge");
  backend = next;
}

export function hasHeadlessChildBackend(): boolean {
  return backend !== undefined;
}

/** Provider-owned transcript files are read on the machine running the child. */
export function readHarnessTextFile(path: string): Promise<string> {
  return invoke<string>(backend ? "harness_read_text_file" : "read_text_file", {
    path,
  });
}

export function prepareMonoCodexStore(
  providerAccountId?: string,
  threadId?: string,
): Promise<{ home: string; hasThread: boolean }> {
  return invoke("codex_mono_store_prepare", { providerAccountId, threadId });
}

export function copyMonoCodexThreads(
  providerAccountId: string | undefined,
  threadId: string,
  paths: string[],
  sqliteHome?: string,
): Promise<void> {
  return invoke("codex_mono_store_copy", {
    providerAccountId,
    threadId,
    paths,
    sqliteHome,
  });
}

/** Copy a native Claude or Codex conversation into another account's home,
 * so that account resumes the same provider session id. */
export function transferProviderSession(
  provider: "claude" | "codex",
  fromAccountId: string | undefined,
  toAccountId: string | undefined,
  providerSessionId: string,
): Promise<void> {
  return invoke("provider_session_transfer", {
    provider,
    fromAccountId,
    toAccountId,
    providerSessionId,
  });
}

export function restoreMonoCodexAgentState(
  providerAccountId: string | undefined,
  threadId: string,
): Promise<void> {
  return invoke("codex_mono_store_restore_agent_state", {
    providerAccountId,
    threadId,
  });
}

function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  return backend
    ? backend.invoke<T>(command, args)
    : tauriInvoke<T>(command, args);
}

function listen<T>(
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<UnlistenFn> {
  return backend ? backend.listen(event, handler) : tauriListen(event, handler);
}

type LinePayload = { sessionId: string; line: string };
// The desktop batches a frame's stdout lines and SSE events into one event;
// the remote host still sends them one at a time.
type LinesPayload = LinePayload | { sessionId: string; lines: string[] };
type ExitPayload = { sessionId: string; code: number | null; pid?: number; treeExited?: boolean };
type SsePayload =
  { sessionId: string; data: string } | { sessionId: string; events: string[] };
type SseEndPayload = { sessionId: string; error?: string | null };

type LineHandler = (line: string) => void;
type ExitHandler = (code: number | null) => void;
type SseHandler = (data: string) => void;
type SseEndHandler = (error?: string) => void;

const lineHandlers = new Map<string, LineHandler>();
const exitHandlers = new Map<string, ExitHandler>();
const lineBuffer = new Map<string, string[]>();
const stderrHandlers = new Map<string, LineHandler>();
const sseHandlers = new Map<string, SseHandler>();
const sseEndHandlers = new Map<string, SseEndHandler>();
const sseBuffer = new Map<string, string[]>();
// Output is broadcast to every window. Only ids this window spawned or opened
// may buffer while unwatched; anything else would be held until the bridge
// is torn down, since nothing here ever watches or unwatches it.
const ownedChildren = new Set<string>();
const ownedSse = new Set<string>();
const livePid = new Map<string, number>();
const refusedKills = new Map<string, number>();
// Killed, exit not seen yet: a Stop that follows the kill still has to wait.
// Each pid keeps the time of its kill; one whose exit never arrives is dropped
// after DYING_MS, long after the kill's own SIGKILL.
const dyingPid = new Map<string, Map<number, number>>();
const DYING_MS = 10_000;
// Spawns still crossing the bridge: no pid to wait on yet.
const spawning = new Map<string, number>();
const exitWaiters = new Set<(exit: ExitPayload) => void>();
const pendingExit = new Map<string, ExitPayload[]>();

function finishChildExit({ sessionId, code, treeExited }: ExitPayload): void
{
  livePid.delete(sessionId);
  refusedKills.delete(sessionId);
  // A stopped retry must not wait for a process already known to be gone.
  if (treeExited) {
    ownedChildren.delete(sessionId);
  }
  const handler = exitHandlers.get(sessionId);
  gate.ready(sessionId);
  handler?.(code);
}

/** True when this exit belongs to the child we currently have spawned. */
export function isCurrentChildExit(
  expectedPid: number | undefined,
  exitedPid: number | undefined,
): boolean {
  if (expectedPid == null || expectedPid <= 0) return false;
  if (exitedPid == null || exitedPid <= 0) return false;
  return exitedPid === expectedPid;
}

const MAX_BUFFERED = 1000;
let bridge: Promise<UnlistenFn[]> | null = null;
let bridgeAttempt: symbol | null = null;
let users = 0;
let teardownTimer: ReturnType<typeof setTimeout> | undefined;

function pushBounded(
  map: Map<string, string[]>,
  sessionId: string,
  item: string,
) {
  const queued = map.get(sessionId) ?? [];
  queued.push(item);
  if (queued.length > MAX_BUFFERED) {
    queued.splice(0, queued.length - MAX_BUFFERED);
  }
  map.set(sessionId, queued);
}

function ensureBridge() {
  if (bridge) return;
  let failed = false;
  const installed: UnlistenFn[] = [];
  const register = (pending: Promise<UnlistenFn>) =>
    pending.then((unlisten) => {
      if (failed) {
        unlisten();
        return () => undefined;
      }
      installed.push(unlisten);
      return unlisten;
    });
  const attempt = Symbol("bridge-installation");
  bridgeAttempt = attempt;
  const installation = Promise.all([
    register(
      listen<LinesPayload>("harness-stdout", (event) => {
        const { payload } = event;
        const { sessionId } = payload;
        const lines = "lines" in payload ? payload.lines : [payload.line];
        if (lines.length) {
          gate.ready(sessionId);
        }
        for (const line of lines) {
          // A handler may detach mid-batch; later lines follow the old path.
          const handler = lineHandlers.get(sessionId);
          if (handler) handler(line);
          else if (ownedChildren.has(sessionId)) {
            pushBounded(lineBuffer, sessionId, line);
          }
        }
      }),
    ),
    register(
      listen<LinePayload>("harness-stderr", (event) => {
        const { sessionId, line } = event.payload;
        stderrHandlers.get(sessionId)?.(line);
      }),
    ),
    register(
      listen<ExitPayload>("harness-exit", (event) => {
        const { sessionId, pid } = event.payload;
        for (const notify of exitWaiters) notify(event.payload);
        if (pid != null) {
          const dying = dyingPid.get(sessionId);
          dying?.delete(pid);
          if (dying?.size === 0) dyingPid.delete(sessionId);
        }
        if (pid == null || pid <= 0) {
          gate.ready(sessionId);
          return;
        }
        const currentPid = livePid.get(sessionId);
        if (isCurrentChildExit(currentPid, pid)) {
          finishChildExit(event.payload);
          return;
        }
        if (currentPid != null) return;
        if (!spawning.has(sessionId)) {
          // Stop already forgot the pid, but the start may still hold a place.
          gate.ready(sessionId);
          return;
        }
        // An older process can exit before the new start tells us its pid.
        const exits = pendingExit.get(sessionId) ?? [];
        exits.push(event.payload);
        if (exits.length > 8) exits.splice(0, exits.length - 8);
        pendingExit.set(sessionId, exits);
      }),
    ),
    register(
      listen<SsePayload>("harness-sse", (event) => {
        const { payload } = event;
        const { sessionId } = payload;
        const events = "events" in payload ? payload.events : [payload.data];
        if (events.length) {
          gate.ready(sessionId);
        }
        for (const data of events) {
          const handler = sseHandlers.get(sessionId);
          if (handler) handler(data);
          else if (ownedSse.has(sessionId)) {
            pushBounded(sseBuffer, sessionId, data);
          }
        }
      }),
    ),
    register(
      listen<SseEndPayload>("harness-sse-end", (event) => {
        const { sessionId, error } = event.payload;
        sseEndHandlers.get(sessionId)?.(error ?? undefined);
      }),
    ),
  ]).catch((error: unknown) => {
    failed = true;
    installed.splice(0).forEach((unlisten) => unlisten());
    if (bridgeAttempt === attempt) {
      bridge = null;
      bridgeAttempt = null;
    }
    throw error;
  });
  void installation.catch(() => undefined);
  bridge = installation;
}

function teardownBridge() {
  cancelWaitingStarts();
  const pending = bridge;
  bridge = null;
  bridgeAttempt = null;
  lineHandlers.clear();
  exitHandlers.clear();
  lineBuffer.clear();
  stderrHandlers.clear();
  sseHandlers.clear();
  sseEndHandlers.clear();
  sseBuffer.clear();
  ownedChildren.clear();
  ownedSse.clear();
  livePid.clear();
  refusedKills.clear();
  dyingPid.clear();
  spawning.clear();
  pendingExit.clear();
  void pending?.then((fns) => fns.forEach((fn) => fn())).catch(() => undefined);
}

export function startHarnessBridge(): () => void {
  users += 1;
  if (teardownTimer) {
    clearTimeout(teardownTimer);
    teardownTimer = undefined;
  }
  ensureBridge();
  return () => {
    users -= 1;
    if (users > 0) return;
    users = 0;
    teardownTimer = setTimeout(() => {
      teardownTimer = undefined;
      if (users === 0) teardownBridge();
    }, 0);
  };
}

export async function acquireHarnessBridge(): Promise<() => void> {
  const release = startHarnessBridge();
  const installation = bridge;
  try {
    await installation;
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    users = 0;
    if (teardownTimer) {
      clearTimeout(teardownTimer);
      teardownTimer = undefined;
    }
    teardownBridge();
  });
}

export function watchChild(
  sessionId: string,
  onLine: LineHandler,
  onExit: ExitHandler,
  onStderr?: LineHandler,
) {
  const queued = lineBuffer.get(sessionId);
  lineBuffer.delete(sessionId);
  lineHandlers.set(sessionId, onLine);
  exitHandlers.set(sessionId, onExit);
  if (onStderr) stderrHandlers.set(sessionId, onStderr);
  if (queued) queued.forEach(onLine);
}

// A queued retry installs listeners but owns no process or pending exit.
export function detachChildListeners(sessionId: string): void
{
  lineHandlers.delete(sessionId);
  exitHandlers.delete(sessionId);
  lineBuffer.delete(sessionId);
  stderrHandlers.delete(sessionId);
}

export function unwatchChild(sessionId: string) {
  detachChildListeners(sessionId);
  ownedChildren.delete(sessionId);
  pendingExit.delete(sessionId);
}

export function watchSse(
  sessionId: string,
  onData: SseHandler,
  onEnd?: SseEndHandler,
) {
  const queued = sseBuffer.get(sessionId);
  sseBuffer.delete(sessionId);
  sseHandlers.set(sessionId, onData);
  if (onEnd) sseEndHandlers.set(sessionId, onEnd);
  if (queued) queued.forEach(onData);
}

export function unwatchSse(sessionId: string) {
  sseHandlers.delete(sessionId);
  sseEndHandlers.delete(sessionId);
  sseBuffer.delete(sessionId);
  ownedSse.delete(sessionId);
}

export async function spawnChild(
  sessionId: string,
  command: string,
  args: string[],
  cwd: string,
  account?: { provider: "claude" | "codex"; id: string },
  binaryProvider?: ConfigurableBinaryProvider,
  codexStore?: "mono",
  /** `devin acp` only: start with an approval rule for every edit. */
  devinAskEdits?: boolean,
  effortAuto?: boolean,
): Promise<void> {
  const binaryPath = binaryProvider
    ? runtimeProviderBinaryPath(binaryProvider)
    : undefined;
  await startChild(sessionId, command, "harness_spawn", {
    command,
    args,
    cwd,
    account,
    binaryProvider,
    binaryPath,
    ...(codexStore ? { codexStore } : {}),
    ...(devinAskEdits ? { devinAskEdits } : {}),
    ...(effortAuto ? { effortAuto } : {}),
  });
}

/** Start an added agent. Only its id goes across: the program that starts it
 * (the Mac app or the engine) runs the command a person approved there. */
export async function spawnAddedAgent(
  sessionId: string,
  id: AddedHarness,
  cwd: string,
  onStart?: () => void,
): Promise<void>
{
  await startChild(sessionId, id, "harness_spawn_agent", { agent: id, cwd }, onStart);
}

async function startChild(
  sessionId: string,
  name: string,
  request: "harness_spawn" | "harness_spawn_agent",
  args: Record<string, unknown>,
  onStart?: () => void,
): Promise<void>
{
  const listener = lineHandlers.get(sessionId);
  let began = false;
  let acquired = false;
  let pid: number;
  try {
    pid = await gate.run(sessionId, () => {
      onStart?.();
      // Stop only waits for children whose start has reached the app core.
      began = true;
      livePid.delete(sessionId);
      pendingExit.delete(sessionId);
      // A failed retry cannot confirm the previous process tree has exited.
      acquired = !ownedChildren.has(sessionId);
      ownedChildren.add(sessionId);
      spawning.set(sessionId, (spawning.get(sessionId) ?? 0) + 1);
      return invoke<number>(request, { sessionId, ...args });
    }, { exempt: isAppHelperChild(sessionId) });
  } catch (error) {
    if (acquired && spawning.get(sessionId) === 1 && !livePid.has(sessionId)) {
      ownedChildren.delete(sessionId);
      pendingExit.delete(sessionId);
    }
    if (error instanceof StartCancelled || error instanceof StartRefused) {
      if (listener && lineHandlers.get(sessionId) === listener) {
        detachChildListeners(sessionId);
      }
    } else {
      report(error, "harness:spawn", { sessionId, command: name });
    }
    throw error;
  } finally {
    if (began) {
      const left = (spawning.get(sessionId) ?? 1) - 1;
      if (left > 0) {
        spawning.set(sessionId, left);
      } else {
        spawning.delete(sessionId);
      }
    }
  }
  if (typeof pid !== "number" || pid <= 0) return;
  livePid.set(sessionId, pid);
  refusedKills.delete(sessionId);
  const exits = pendingExit.get(sessionId);
  pendingExit.delete(sessionId);
  const exited = exits?.find((event) => event.pid === pid);
  if (!exited) return;
  finishChildExit(exited);
}

/** The Clupiler session whose CLI runs as `pid` in this window, if any. */
export function sessionIdForPid(pid: number): string | undefined
{
  for (const [sessionId, known] of livePid) {
    if (known === pid) {
      return sessionId;
    }
  }
  return undefined;
}

/** The process a session's CLI runs as in this window, if any. */
export function pidForSession(sessionId: string): number | undefined
{
  return livePid.get(sessionId);
}

/** The Mac lists processes from every window. Only this one can stop its agents. */
export function liveAgentKeys(): string[] {
  return [...livePid.keys()].filter((key) => !isAppHelperChild(key));
}

export function writeChild(sessionId: string, line: string): Promise<void> {
  return invoke("harness_write", { sessionId, line });
}

/** A stop unhooks the adapter before sending SIGTERM. A continuation must
 * still confirm the original process group exited, even if its id is reused. */
export async function stopAndWaitForChildExit(
  sessionId: string,
  stop: () => Promise<void>,
): Promise<void> {
  const pid = livePid.get(sessionId);
  if (pid == null) {
    // A spawn can still be crossing the bridge. Stop it, but don't treat
    // the acknowledgement as proof that the untracked child is gone.
    const unconfirmed = ownedChildren.has(sessionId);
    await stop();
    if (unconfirmed) throw new Error("Child exit was not confirmed");
    return;
  }
  let notify!: (exit: ExitPayload) => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<void>((resolve, reject) => {
    notify = (exit) => {
      if (exit.sessionId !== sessionId || exit.pid !== pid) return;
      if (exit.treeExited === true) resolve();
      else reject(new Error("Child exit was not confirmed"));
    };
    exitWaiters.add(notify);
    timer = setTimeout(
      () => reject(new Error("Child exit was not confirmed")),
      10_000,
    );
  });
  try {
    await Promise.all([stop(), exited]);
  } finally {
    clearTimeout(timer);
    exitWaiters.delete(notify);
  }
}

/** The same promise for a chat's Stop: an adapter may run its process under a
 * key of its own per start (`<chat id>#<n>`, as Antigravity does), so the
 * wait covers the chat's id and every such key. It also covers a process the
 * adapter's cancel killed just before, whose exit has not been seen yet. */
export async function stopAndWaitForSessionExit(
  sessionId: string,
  stop: () => Promise<void>,
): Promise<void> {
  const prefix = `${sessionId}#`;
  const mine = (key: string) => key === sessionId || key.startsWith(prefix);
  const retry = [...refusedKills].filter(([key]) => mine(key));
  const tag = (key: string, pid: number) => `${pid} ${key}`;
  const waiting = new Set<string>();
  for (const [key, pid] of livePid) {
    if (mine(key)) waiting.add(tag(key, pid));
  }
  const now = Date.now();
  for (const [key, pids] of dyingPid) {
    for (const [pid, killedAt] of pids) {
      if (now - killedAt > DYING_MS) pids.delete(pid);
      else if (mine(key)) waiting.add(tag(key, pid));
    }
    if (pids.size === 0) dyingPid.delete(key);
  }
  // A spawn still crossing the bridge has no pid to wait on.
  const unconfirmed =
    [...spawning.keys()].some(mine) ||
    [...ownedChildren].some((key) => mine(key) && !livePid.has(key));
  if (waiting.size === 0) {
    await stop();
    if (unconfirmed) throw new Error("Child exit was not confirmed");
    return;
  }
  let notify!: (exit: ExitPayload) => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<void>((resolve, reject) => {
    notify = (exit) => {
      if (exit.pid == null) return;
      const key = tag(exit.sessionId, exit.pid);
      if (!waiting.has(key)) return;
      if (exit.treeExited !== true) {
        reject(new Error("Child exit was not confirmed"));
        return;
      }
      waiting.delete(key);
      if (waiting.size === 0) resolve();
    };
    exitWaiters.add(notify);
    timer = setTimeout(
      () => reject(new Error("Child exit was not confirmed")),
      10_000,
    );
  });
  const stopChildren = async () => {
    await stop();
    // An adapter can forget its numbered child even when the kill failed.
    for (const [key, pid] of retry) {
      if (livePid.get(key) === pid && !spawning.has(key)) {
        await killChild(key);
      }
    }
  };
  try {
    await Promise.all([stopChildren(), exited]);
  } finally {
    clearTimeout(timer);
    exitWaiters.delete(notify);
  }
  if (unconfirmed) throw new Error("Child exit was not confirmed");
}

export async function killChild(sessionId: string): Promise<void> {
  refusedKills.delete(sessionId);
  const cancelled = gate.cancel(sessionId);
  const pid = livePid.get(sessionId);
  if (cancelled && pid == null && !spawning.has(sessionId)) {
    detachChildListeners(sessionId);
    return;
  }
  if (pid != null) {
    const dying = dyingPid.get(sessionId) ?? new Map<number, number>();
    dying.set(pid, Date.now());
    dyingPid.set(sessionId, dying);
  }
  livePid.delete(sessionId);
  pendingExit.delete(sessionId);
  unwatchChild(sessionId);
  try {
    await invoke<void>("harness_kill", { sessionId });
  } catch (error) {
    // A refused kill still needs a retry, unless the child exited or was replaced.
    const dying = dyingPid.get(sessionId);
    if (pid != null && dying?.delete(pid)) {
      if (!dying.size) {
        dyingPid.delete(sessionId);
      }
      if (!spawning.has(sessionId) && !livePid.has(sessionId)) {
        livePid.set(sessionId, pid);
        refusedKills.set(sessionId, pid);
      }
    }
    throw error;
  }
}

function cancelWaitingStarts(): void
{
  for (const key of gate.waiting()) {
    gate.cancel(key);
  }
}

export function killAllChildren(): Promise<void> {
  cancelWaitingStarts();
  lineHandlers.clear();
  exitHandlers.clear();
  lineBuffer.clear();
  stderrHandlers.clear();
  sseHandlers.clear();
  sseEndHandlers.clear();
  sseBuffer.clear();
  ownedChildren.clear();
  ownedSse.clear();
  livePid.clear();
  refusedKills.clear();
  dyingPid.clear();
  spawning.clear();
  pendingExit.clear();
  return invoke("harness_kill_all");
}

type ResolvedHarnessBinary = { path: string; args?: string[] };

async function resolveHarnessBinary(
  provider: ConfigurableBinaryProvider,
  binaryPath?: string | null,
): Promise<ResolvedHarnessBinary> {
  const configuredPath =
    binaryPath === undefined
      ? runtimeProviderBinaryPath(provider)
      : binaryPath?.trim();
  if (configuredPath) {
    return invoke("harness_resolve_configured", {
      provider,
      binaryPath: configuredPath,
    });
  }
  const command: Record<ConfigurableBinaryProvider, string> = {
    claude: "harness_resolve_claude",
    codex: "harness_resolve_codex",
    cursor: "harness_resolve_cursor",
    grok: "harness_resolve_grok",
    opencode: "harness_resolve_opencode",
    pi: "harness_resolve_pi",
    omp: "harness_resolve_omp",
    fx: "harness_resolve_fx",
    hermes: "harness_resolve_hermes",
    antigravity: "harness_resolve_antigravity",
    devin: "harness_resolve_devin",
    deepseek: "harness_resolve_deepseek",
  };
  return invoke(command[provider]);
}

/** Where an added agent's approved command is on this computer. Rejects when it isn't. */
export function resolveAddedAgent(id: AddedHarness): Promise<{ path: string }>
{
  return invoke("harness_resolve_agent", { agent: id });
}

export function resolveCursorBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("cursor", binaryPath);
}

export function resolveCodexBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("codex", binaryPath);
}

export function resolveOpenCodeBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("opencode", binaryPath);
}

export function resolveClaudeBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("claude", binaryPath);
}

export function resolvePiBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("pi", binaryPath);
}

export function resolveOmpBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("omp", binaryPath);
}

export function resolveFxBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("fx", binaryPath);
}

export function resolveGrokBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("grok", binaryPath);
}

export function resolveHermesBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("hermes", binaryPath);
}

export function resolveDevinBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("devin", binaryPath);
}

export function resolveDeepSeekBinary(
  binaryPath?: string | null,
): Promise<{ path: string }> {
  return resolveHarnessBinary("deepseek", binaryPath);
}

export function resolveAntigravityBinary(
  binaryPath?: string | null,
): Promise<{ path: string; args: string[] }> {
  return resolveHarnessBinary("antigravity", binaryPath) as Promise<{
    path: string;
    args: string[];
  }>;
}

export function freeHarnessPort(): Promise<number> {
  return invoke("harness_free_port");
}

export function harnessHttp(input: {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<{ status: number; body: string }> {
  return invoke("harness_http", input);
}

export function openHarnessSse(
  sessionId: string,
  url: string,
  headers?: Record<string, string>,
): Promise<void> {
  ownedSse.add(sessionId);
  return invoke("harness_sse_open", { sessionId, url, headers });
}

export function closeHarnessSse(sessionId: string): Promise<void> {
  unwatchSse(sessionId);
  return invoke("harness_sse_close", { sessionId });
}

export type HarnessBinaryInspection = {
  path: string;
  version?: string;
  error?: string;
};

export function inspectHarnessBinary(
  provider: ConfigurableBinaryProvider,
  binaryPath?: string | null,
): Promise<HarnessBinaryInspection> {
  return resolveHarnessBinary(provider, binaryPath).then(async (resolved) => {
    if (provider === "antigravity") {
      return { path: resolved.path, version: "ACP server" };
    }
    try {
      const version = (
        await execChild(
          resolved.path,
          ["--version"],
          undefined,
          provider,
          binaryPath,
        )
      ).trim();
      return /\d+\.\d+\.\d+/.test(version)
        ? { path: resolved.path, version }
        : { path: resolved.path, error: "CLI returned no valid version." };
    } catch (error) {
      return {
        path: resolved.path,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/** Runs the CLI's own self-update against the binary Clupiler uses. */
export async function updateHarnessCli(
  provider: ConfigurableBinaryProvider,
): Promise<void> {
  const resolved = await resolveHarnessBinary(provider);
  await invoke("harness_update", {
    command: resolved.path,
    binaryProvider: provider,
    binaryPath: runtimeProviderBinaryPath(provider),
  });
}

export function execChild(
  command: string,
  args: string[],
  cwd?: string,
  binaryProvider?: ConfigurableBinaryProvider,
  binaryPathOverride?: string | null,
): Promise<string> {
  const binaryPath =
    binaryPathOverride === undefined && binaryProvider
      ? runtimeProviderBinaryPath(binaryProvider)
      : binaryPathOverride;
  return invoke("harness_exec", {
    command,
    args,
    cwd,
    binaryProvider,
    binaryPath,
  });
}

export type OpenCodeState = {
  /** Changes when a running OpenCode server holds stale keys or settings. */
  stamp: string;
  /** Names the user gave providers in their OpenCode settings, by id. */
  names: Record<string, string>;
};

export function readOpenCodeState(): Promise<OpenCodeState> {
  return invoke("opencode_state");
}

/** Undefined when OpenCode's files can't be read: nothing to compare then. */
export async function openCodeStamp(): Promise<string | undefined> {
  try {
    return (await readOpenCodeState()).stamp;
  } catch {
    return undefined;
  }
}

/** Text of the global `opencode.json` and `opencode.jsonc`, null when missing. */
export type OpenCodeConfigFiles = { json: string | null; jsonc: string | null };

export function readOpenCodeConfig(): Promise<OpenCodeConfigFiles> {
  return invoke("opencode_config_read");
}

/** False when the file no longer holds `expected`; nothing is written then. */
export function writeOpenCodeConfig(
  file: keyof OpenCodeConfigFiles,
  expected: string | null,
  text: string,
): Promise<boolean> {
  return invoke("opencode_config_write", { file, expected, text });
}

/** A local GET whose reply can hold keys: only the fields named in `keep`
 * ever reach this side. */
export function harnessHttpPick(input: {
  url: string;
  headers?: Record<string, string>;
  keep: string[];
  timeoutMs?: number;
}): Promise<{ status: number; body: string }> {
  return invoke("harness_http_pick", input);
}

/** Model ids an OpenAI-compatible address offers. */
export function readEndpointModels(
  url: string,
  key?: string,
): Promise<{ status: number; models: string[] }> {
  return invoke("endpoint_models", { url, key: key?.trim() || null });
}
