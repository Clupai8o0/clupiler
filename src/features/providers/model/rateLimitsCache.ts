import { useSyncExternalStore } from "react";
import {
  errorRateLimits,
  fetchingRateLimits,
  idleRateLimits,
  RATE_LIMIT_POLL_MS,
  RATE_LIMIT_RETRY_MS,
  type ProviderRateLimits,
  type RateLimitProvider,
} from "./rateLimits";
import {
  fetchClaudeRateLimits,
  fetchCodexRateLimits,
  fetchDevinRateLimits,
  fetchOpencodeGoRateLimits,
} from "./rateLimitsFetch";
import { isFeatureOn } from "../../switches/model/featureSwitches";

const snapshots = new Map<string, ProviderRateLimits>();
const pending = new Map<string, Promise<ProviderRateLimits>>();
const queuedRefreshes = new Map<string, Promise<ProviderRateLimits>>();
const listeners = new Set<() => void>();
/** Accounts whose last read failed: how often in a row, and when to try again. */
const failures = new Map<string, { count: number; retryAt: number }>();
let allSnapshots: Record<string, ProviderRateLimits> = {};

function keyFor(provider: RateLimitProvider, accountId: string): string {
  return `${provider}:${accountId}`;
}

function publish(key: string, value: ProviderRateLimits): void {
  snapshots.set(key, value);
  allSnapshots = { ...allSnapshots, [key]: value };
  for (const listener of listeners) listener();
}

export function subscribeRateLimits(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAllRateLimits(): Record<string, ProviderRateLimits> {
  return allSnapshots;
}

export function getCachedRateLimits(
  provider: RateLimitProvider,
  accountId = "default",
): ProviderRateLimits {
  return snapshots.get(keyFor(provider, accountId)) ?? idle[provider];
}

const idle: Record<RateLimitProvider, ProviderRateLimits> = {
  claude: idleRateLimits("claude"),
  codex: idleRateLimits("codex"),
  opencode: idleRateLimits("opencode"),
  devin: idleRateLimits("devin"),
};

export function useCachedRateLimits(
  provider: RateLimitProvider,
  accountId = "default",
): ProviderRateLimits {
  return useSyncExternalStore(
    subscribeRateLimits,
    () => getCachedRateLimits(provider, accountId),
    () => getCachedRateLimits(provider, accountId),
  );
}

export function setCachedRateLimits(
  provider: RateLimitProvider,
  accountId: string,
  value: ProviderRateLimits,
): void {
  const key = keyFor(provider, accountId);
  noteResult(key, value.status);
  publish(key, value);
}

/** A failed read is tried again after 1 min, then 2, 4, 8, up to 15. */
function noteResult(key: string, status: ProviderRateLimits["status"]): void {
  if (status !== "error") {
    failures.delete(key);
    return;
  }
  const count = (failures.get(key)?.count ?? 0) + 1;
  failures.set(key, {
    count,
    retryAt:
      Date.now() +
      Math.min(RATE_LIMIT_RETRY_MS * 2 ** (count - 1), RATE_LIMIT_POLL_MS),
  });
}

/**
 * Fetch an account once per window lifetime, or again on explicit refresh.
 * A failed read is not an answer: a later call reads again once its wait is over.
 */
export function loadRateLimits(
  provider: RateLimitProvider,
  accountId = "default",
  force = false,
): Promise<ProviderRateLimits> {
  const key = keyFor(provider, accountId);
  const running = pending.get(key);
  if (running) {
    if (!force) return running;
    const queued = queuedRefreshes.get(key);
    if (queued) return queued;
    const next = running.then(() => loadRateLimits(provider, accountId, true));
    queuedRefreshes.set(key, next);
    void next.finally(() => {
      if (queuedRefreshes.get(key) === next) queuedRefreshes.delete(key);
    });
    return next;
  }
  const cached = snapshots.get(key);
  if (
    cached &&
    !force &&
    (cached.status !== "error" ||
      Date.now() < (failures.get(key)?.retryAt ?? 0))
  ) {
    return Promise.resolve(cached);
  }

  if (provider === "devin" && !isFeatureOn("provider.devin")) {
    publish(key, idle[provider]);
    return Promise.resolve(idle[provider]);
  }
  publish(key, fetchingRateLimits(provider, cached));
  const run = (async () => {
    try {
      const result =
        provider === "claude"
          ? await fetchClaudeRateLimits(accountId)
          : provider === "codex"
            ? await fetchCodexRateLimits(accountId)
            : provider === "devin"
              ? await fetchDevinRateLimits()
              : await fetchOpencodeGoRateLimits();
      noteResult(key, result.status);
      publish(key, result);
      return result;
    } catch (error) {
      const result = errorRateLimits(
        provider,
        error instanceof Error ? error.message : String(error),
        getCachedRateLimits(provider, accountId),
      );
      noteResult(key, "error");
      publish(key, result);
      return result;
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, run);
  return run;
}

/** Also used when an account is removed and by tests that need a clean cache. */
export function clearCachedRateLimits(
  provider?: RateLimitProvider,
  accountId?: string,
): void {
  if (provider && accountId) {
    const key = keyFor(provider, accountId);
    snapshots.delete(key);
    failures.delete(key);
    const { [key]: _removed, ...rest } = allSnapshots;
    allSnapshots = rest;
  } else {
    snapshots.clear();
    failures.clear();
    allSnapshots = {};
  }
  for (const listener of listeners) listener();
}
