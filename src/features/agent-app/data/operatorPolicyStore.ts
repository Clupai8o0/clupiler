import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { redactSecrets, verificationTail } from "../../../shared/lib/redactSecrets";
import type { VerifyOutcome } from "../../orchestration/model/orchestrationVerify";
import { DEFAULT_ROUTING } from "../../orchestration/model/routingPolicy";
import {
  operatorProject,
  operatorReach,
  operatorWorkspaceClient,
  parseOperatorPolicy,
  withCanonicalPaths,
  type OperatorPolicy,
} from "../model/operatorPolicy";

/** Rust sends this to every window after the policy file is saved. */
export const OPERATOR_POLICY_CHANGED = "operator-policy-changed";

/** Rust obtains the shell command from policy; JS supplies only project identity. */
export async function runVerify(
  project: string,
  cwd: string,
  runId: string,
  signal: AbortSignal,
): Promise<VerifyOutcome> {
  signal.throwIfAborted();
  const cancel = () => {
    void invoke("operator_verify_cancel", { runId }).catch((error) => {
      console.error("Could not cancel verification:", error);
    });
  };
  // invoke sends the start before cancel, including an abort in this turn.
  const pending = invoke<VerifyOutcome>("operator_verify_run", { project, cwd, runId });
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const result = await pending;
    signal.throwIfAborted();
    return { ...result, output: verificationTail(result.output) };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

let cache: Promise<OperatorPolicy> | undefined;
let lastPolicy: OperatorPolicy | undefined;
let loadError: { path: string; message: string } | undefined;
const errorListeners = new Set<() => void>();

export function cachedOperatorPolicy() {
  return lastPolicy;
}

export function operatorPolicyError() {
  return loadError;
}

export function subscribeOperatorPolicyError(listener: () => void) {
  errorListeners.add(listener);
  return () => { errorListeners.delete(listener); };
}

function rememberError(error?: unknown) {
  const text = error == null ? "" : redactSecrets(error instanceof Error ? error.message : String(error));
  const match = /^(.*operator-policy\.json): (.*)$/.exec(text);
  const next = text ? { path: match?.[1] ?? "operator-policy.json", message: match?.[2] ?? text } : undefined;
  if (next?.message === loadError?.message && next?.path === loadError?.path) return;
  loadError = next;
  for (const listener of errorListeners) listener();
}

let routing = DEFAULT_ROUTING;
const routingListeners = new Set<() => void>();

/** Account picks and the quota writer never wait for a policy read. */
export function cachedRoutingSettings() {
  return routing;
}

export function subscribeRoutingSettings(listener: () => void) {
  routingListeners.add(listener);
  return () => routingListeners.delete(listener);
}

function rememberRouting(policy: OperatorPolicy) {
  lastPolicy = policy;
  rememberError();
  const next = policy.routing ?? DEFAULT_ROUTING;
  if (JSON.stringify(next) === JSON.stringify(routing)) return;
  routing = next;
  for (const listener of routingListeners) listener();
}
// Bumped by every save or outside change, so an older read never lands
// in the cache after a newer policy.
let generation = 0;
let reads = 0;
let answered = 0;
let unreadable = false;
const listeners = new Set<() => void>();
let watching = false;

// The text each policy was read from, so a save can tell whether the file has
// changed since.
const texts = new WeakMap<OperatorPolicy, string>();

function read(): Promise<OperatorPolicy> {
  return invoke<string | null>("operator_policy_load").then((text) => {
    if (text == null) return parseOperatorPolicy(null);
    // Only a missing file means "no rules". A file that says null is broken.
    const policy = parseOperatorPolicy(JSON.parse(text) ?? text);
    texts.set(policy, text);
    return policy;
  });
}

const sameRules = (a: OperatorPolicy, b: OperatorPolicy) =>
  JSON.stringify(a) === JSON.stringify(b);

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Reads the file now. Reads can answer out of order, so one that a later read,
 * a save or another window has overtaken gives what is known since instead.
 */
function readNow(fresh: boolean): Promise<OperatorPolicy> {
  const seen = generation;
  const turn = ++reads;
  const overtaken = () => {
    if (generation !== seen || turn < answered) return true;
    answered = turn;
    return false;
  };
  return read().then(
    (policy) => {
      if (overtaken()) return loadOperatorPolicy();
      // Someone may still show what it said before, or that it couldn't be
      // read. A plain read only runs when they have all been told to ask.
      const news = unreadable || (fresh && !!lastPolicy && !sameRules(policy, lastPolicy));
      unreadable = false;
      cache = Promise.resolve(policy);
      rememberRouting(policy);
      if (news) notify();
      return policy;
    },
    (error) => {
      if (overtaken()) return loadOperatorPolicy();
      cache = undefined;
      rememberError(error);
      // What was read before is no longer known to be true, so whoever shows
      // it has to ask again. A plain read only runs when nothing is known, and
      // everyone waiting for it hears about the failure from the read itself.
      const tell = fresh && !unreadable;
      unreadable = true;
      if (tell) notify();
      throw error;
    },
  );
}

/**
 * The policy file's contents, cached for this window's UI. `fresh` reads
 * the file now; the app CLI does so on every request, because another
 * window may have changed the policy a moment ago.
 */
export function loadOperatorPolicy(
  options: { fresh?: boolean } = {},
): Promise<OperatorPolicy> {
  if (options.fresh) return readNow(true);
  cache ??= readNow(false);
  return cache;
}

/** Recheck a deferred launch or delivery against both spellings of each path. */
export async function loadProjectAccess(cwd: string, from = cwd, checkout?: string) {
  const canonical = (path: string) =>
    invoke<string>("operator_path_canonical", { path });
  const [policy, real, source, worktree] = await Promise.all([
    loadOperatorPolicy({ fresh: true }).then((policy) =>
      withCanonicalPaths(policy, canonical),
    ),
    canonical(cwd),
    from === cwd ? undefined : canonical(from),
    checkout && checkout !== cwd ? canonical(checkout) : undefined,
  ]);
  const given = operatorProject(policy, cwd);
  const resolved = operatorProject(policy, real);
  return {
    client: operatorWorkspaceClient(policy, cwd, checkout) ||
      operatorWorkspaceClient(policy, real, worktree),
    operator: given.operator && resolved.operator,
    denial:
      operatorReach(policy, from, cwd) ??
      operatorReach(policy, source ?? real, real),
  };
}

/**
 * Saves a policy worked out from `from`, which this store loaded. False, with
 * nothing written, when the file has changed since `from` was read.
 */
export async function saveOperatorPolicy(
  policy: OperatorPolicy,
  from: OperatorPolicy,
): Promise<boolean> {
  const checked = parseOperatorPolicy(policy);
  const text = JSON.stringify(checked);
  const seen = generation;
  const saved = await invoke<boolean>("operator_policy_save", {
    text,
    expected: texts.get(from) ?? null,
  });
  if (saved === false) return false;
  // Every window hears about every save, this one too. If word came before
  // this answer, the file may already hold something newer: go by the file.
  if (generation !== seen) return true;
  texts.set(checked, text);
  generation += 1;
  unreadable = false;
  cache = Promise.resolve(checked);
  rememberRouting(checked);
  notify();
  return true;
}

/** Another window saved: drop the cache and tell this window's listeners. */
function watchOtherWindows(): void {
  if (watching) {
    return;
  }
  watching = true;
  try {
    void listen(OPERATOR_POLICY_CHANGED, () => {
      generation += 1;
      cache = undefined;
      notify();
    }).catch(() => {
      watching = false;
    });
  } catch {
    watching = false;
  }
}

export function subscribeOperatorPolicy(listener: () => void): () => void {
  watchOtherWindows();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
