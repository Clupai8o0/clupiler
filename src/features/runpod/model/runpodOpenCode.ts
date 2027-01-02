import type { OwnEndpoint } from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import type { OpenCodeProviders } from "../../../integrations/harness/providers/opencode/opencodeProviders";
import { runpodEndpoint, type RunpodEndpointInfo } from "./runpodApi";
import { LEGACY_PROVIDER, markedRun, rentedProvider, runpodMarks } from "./runpodEntries";

export type { RunpodEndpointInfo } from "./runpodApi";
export { savedRunpodModels } from "./runpodEntries";

export type RunpodOpenCodeApi = Pick<
  OpenCodeProviders,
  "endpoints" | "saveEndpoint" | "removeEndpoint" | "close"
>;

export type RunpodOpenCodeDeps = {
  endpoint: typeof runpodEndpoint;
  /**
   * The entry in the settings file now: null when there is none, "other" when
   * it is of another kind. Only reads the file, so it can be asked every minute.
   */
  saved: (id: string) => Promise<OwnEndpoint | "other" | null>;
  /** Whether this window's model menu has the model. */
  listed: (id: string, model: string) => Promise<boolean>;
  open: () => Promise<RunpodOpenCodeApi>;
  /** Fails when the menu does not list this model afterwards. */
  showNewModels: (id: string, model: string) => Promise<void>;
  dropModels: (id: string) => Promise<void>;
  /**
   * The run whose model and key are in OpenCode now, or "off:" and the run the
   * user took out themselves. Kept over restarts, so a crash still cleans up.
   */
  added: typeof runpodMarks;
};

async function listed(id: string, model: string): Promise<boolean> {
  const { modelsFor } = await import("../../sessions/model/models");
  return modelsFor("opencode").some(({ nativeId }) => nativeId === `${id}/${model}`);
}

export const appRunpodOpenCodeDeps: RunpodOpenCodeDeps = {
  endpoint: runpodEndpoint,
  saved: async (provider) => {
    const { readOpenCodeConfig } = await import("../../../integrations/harness/core/child");
    const { holdsEntry, readEndpoints } = await import("../../../integrations/harness/providers/opencode/opencodeEndpoints");
    const files = await readOpenCodeConfig();
    return readEndpoints(files).find(({ id }) => id === provider) ?? (holdsEntry(files, provider) ? "other" : null);
  },
  listed,
  open: async () => {
    const { OpenCodeProviders } = await import("../../../integrations/harness/providers/opencode/opencodeProviders");
    return OpenCodeProviders.open();
  },
  showNewModels: async (id, model) => {
    const { showNewModels } = await import("../../providers/model/modelProviders");
    await showNewModels();
    // A failed look leaves the old list without a word, while the GPU is being paid for.
    if (!(await listed(id, model))) {
      throw new Error("OpenCode doesn't list the model yet. Clupiler tries again in a minute.");
    }
  },
  dropModels: async (id) => (await import("../../providers/model/modelProviders")).dropModels(id),
  added: runpodMarks,
};

function wantedEndpoint(info: RunpodEndpointInfo): OwnEndpoint {
  return {
    id: info.id,
    name: info.name,
    url: info.url,
    models: [info.model],
    limits: {
      [info.model]: {
        context: info.contextTokens,
        output: Math.min(32000, Math.floor(info.contextTokens / 4)),
      },
    },
    images: { [info.model]: info.images },
  };
}

/** What this app adds always looks like this, also when its saved mark was lost. */
function isOurs(endpoint: OwnEndpoint): boolean {
  return /^Runpod( \([^)]+\))?$/.test(endpoint.name) && endpoint.url.startsWith("http://127.0.0.1:");
}

/** `later`: another window does it. Ask again soon, in case that window closes first. */
export type RunpodSyncResult = { problem: string } | { later: true } | undefined;

function problemText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// OpenCodeProviders compares the settings file before each write and retries on
// a change. Serialise credentials and marks only for the same provider.
const queues = new Map<string, Promise<unknown>>();

function inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const name = "monocode:runpod:opencode" + (id === LEGACY_PROVIDER ? "" : ":" + id);
  const previous = queues.get(id) ?? Promise.resolve();
  const result = previous.then(() => locks ? locks.request(name, work) : work());
  const tail = result.catch(() => {});
  queues.set(id, tail);
  void tail.then(() => {
    if (queues.get(id) === tail) {
      queues.delete(id);
    }
  });
  return result;
}

/** Keep a manual removal in effect until this particular run is over. */
export function removeByHand(
  id: string,
  remove: () => Promise<void>,
  added: RunpodOpenCodeDeps["added"] = runpodMarks,
): Promise<void> {
  if (!rentedProvider(id)) {
    return remove();
  }
  return inTurn(id, async () => {
    await remove();
    const mark = added.get(id);
    if (mark) {
      added.set(id, `off:${markedRun(mark)}`);
    }
  });
}

function collision(id: string) {
  return { problem: `OpenCode already has a provider called ${id} that Clupiler didn't add. Rename or remove it first.` };
}

async function add(info: RunpodEndpointInfo, deps: RunpodOpenCodeDeps, current: () => boolean): Promise<RunpodSyncResult> {
  const { id, runId, model, mine } = info;
  if (!current()) {
    return;
  }
  const mark = deps.added.get(id);
  if (mark === `off:${runId}` || deps.added.get(LEGACY_PROVIDER) === `off:${runId}`) {
    deps.added.set(id, `off:${runId}`);
    return;
  }
  if (mark === runId) {
    const entry = await deps.saved(id);
    if (entry) {
      // Don't undo a hand edit. A different window may still need the menu.
      if (entry !== "other" && isOurs(entry) && entry.models.includes(model) && !(await deps.listed(id, model))) {
        await deps.showNewModels(id, model);
      }
      return;
    }
  }
  if (!mine) {
    return { later: true };
  }
  const api = await deps.open();
  try {
    const before = (await api.endpoints()).find((entry) => entry.id === id);
    const saved = await deps.saved(id);
    // The settings or this window's snapshot may have changed during startup.
    if (!current() || deps.added.get(id) !== mark || (mark === runId && (before || saved))) {
      return;
    }
    if (saved === "other" || (saved && !isOurs(saved)) || (before && !isOurs(before))) {
      return collision(id);
    }
    deps.added.set(id, `adding:${runId}`);
    // A new run always has a new key, even at the same address.
    await api.saveEndpoint(wantedEndpoint(info), info.key, before);
  } finally {
    await api.close();
  }
  if (current()) {
    await deps.showNewModels(id, model);
    if (deps.added.get(id) === `adding:${runId}`) {
      deps.added.set(id, runId);
    }
  }
}

export async function syncRunpodModel(
  runId: string,
  deps: RunpodOpenCodeDeps = appRunpodOpenCodeDeps,
  current: () => boolean = () => true,
  onProvider?: (id: string) => void,
): Promise<RunpodSyncResult> {
  try {
    const info = await deps.endpoint(runId);
    if (!info || info.runId !== runId) {
      return { later: true };
    }
    if (!current()) {
      return;
    }
    onProvider?.(info.id);
    const result = await inTurn(info.id, () => add(info, deps, current));
    // A live run imported from the old app keeps its old provider until
    // the replacement is usable (or the user took it out themselves).
    const old = deps.added.get(LEGACY_PROVIDER);
    if (!result && current() && old && markedRun(old) === runId) {
      return removeRunpodModel(LEGACY_PROVIDER, runId, deps);
    }
    return result;
  } catch (cause) {
    return { problem: problemText(cause) };
  }
}

export async function removeRunpodModel(
  id: string,
  runId: string,
  deps: RunpodOpenCodeDeps = appRunpodOpenCodeDeps,
): Promise<RunpodSyncResult> {
  try {
    await inTurn(id, async () => {
      const mark = deps.added.get(id);
      if (!mark) {
        // Another window finished first. This window still has its own menu.
        if (!(await deps.saved(id)) && !deps.added.get(id)) {
          await deps.dropModels(id);
        }
        return;
      }
      if (markedRun(mark) !== runId) {
        return;
      }
      // The mark can be newer than the snapshot that scheduled cleanup.
      // Keep a live model, including its opt-out, until Rust says it is off.
      if (id !== LEGACY_PROVIDER && await deps.endpoint(runId)) {
        return;
      }
      if (mark === `off:${runId}`) {
        if (!(await deps.saved(id)) && deps.added.get(id) === mark) {
          await deps.dropModels(id);
        }
        if (deps.added.get(id) === mark) {
          deps.added.set(id, null);
        }
        return;
      }
      const api = await deps.open();
      try {
        const there = (await api.endpoints()).find((entry) => entry.id === id);
        const saved = await deps.saved(id);
        if (deps.added.get(id) !== mark) {
          return;
        }
        if (saved === "other" || (saved && !isOurs(saved)) || (there && !isOurs(there))) {
          deps.added.set(id, null);
          return;
        }
        await api.removeEndpoint(id, isOurs);
      } finally {
        await api.close();
      }
      await deps.dropModels(id);
      deps.added.set(id, null);
    });
  } catch (cause) {
    return { problem: problemText(cause) };
  }
}
