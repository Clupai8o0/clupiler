import type { OwnEndpoint } from "../../../integrations/harness/providers/opencode/opencodeEndpoints";
import type { OpenCodeProviders } from "../../../integrations/harness/providers/opencode/opencodeProviders";
import { runpodEndpoint } from "./runpodApi";

/** Not plain "runpod": that could be a server the user added themselves. */
const ENDPOINT_ID = "clupiler-runpod";

export type RunpodEndpointInfo = {
  url: string;
  key: string;
  model: string;
  contextTokens: number;
  /** The model can see pictures. */
  images: boolean;
  mine: boolean;
};

export type RunpodOpenCodeApi = Pick<
  OpenCodeProviders,
  "endpoints" | "saveEndpoint" | "removeEndpoint" | "close"
>;

export type RunpodOpenCodeDeps = {
  endpoint: () => Promise<RunpodEndpointInfo | null>;
  /**
   * The entry in the settings file now: null when there is none, "other" when
   * it is of another kind. Only reads the file, so it can be asked every minute.
   */
  saved: () => Promise<OwnEndpoint | "other" | null>;
  /** Whether this window's model menu has the model. */
  listed: (model: string) => Promise<boolean>;
  open: () => Promise<RunpodOpenCodeApi>;
  /** Fails when the menu does not list this model afterwards. */
  showNewModels: (model: string) => Promise<void>;
  dropModels: (id: string) => Promise<void>;
  /**
   * The run whose model and key are in OpenCode now, or "off:" and the run the
   * user took out themselves. Kept over restarts, so a crash still cleans up.
   */
  added: { get: () => string | null; set: (runId: string | null) => void };
};

const ADDED_KEY = "monocode.runpod.opencode";

async function listed(model: string): Promise<boolean> {
  const { modelsFor } = await import("../../sessions/model/models");
  return modelsFor("opencode").some(({ nativeId }) => nativeId === `${ENDPOINT_ID}/${model}`);
}

export const appRunpodOpenCodeDeps: RunpodOpenCodeDeps = {
  endpoint: runpodEndpoint,
  saved: async () => {
    const { readOpenCodeConfig } = await import("../../../integrations/harness/core/child");
    const { holdsEntry, readEndpoints } = await import("../../../integrations/harness/providers/opencode/opencodeEndpoints");
    const files = await readOpenCodeConfig();
    return readEndpoints(files).find(({ id }) => id === ENDPOINT_ID) ?? (holdsEntry(files, ENDPOINT_ID) ? "other" : null);
  },
  listed,
  open: async () => {
    const { OpenCodeProviders } = await import("../../../integrations/harness/providers/opencode/opencodeProviders");
    return OpenCodeProviders.open();
  },
  showNewModels: async (model) => {
    const { showNewModels } = await import("../../providers/model/modelProviders");
    await showNewModels();
    // A failed look leaves the old list without a word, while the GPU is being paid for.
    if (!(await listed(model))) {
      throw new Error("OpenCode doesn't list the model yet. Clupiler tries again in a minute.");
    }
  },
  dropModels: async (id) => (await import("../../providers/model/modelProviders")).dropModels(id),
  added: {
    get: () => localStorage.getItem(ADDED_KEY),
    set: (runId) =>
      runId === null ? localStorage.removeItem(ADDED_KEY) : localStorage.setItem(ADDED_KEY, runId),
  },
};

function wantedEndpoint(info: RunpodEndpointInfo): OwnEndpoint {
  return {
    id: ENDPOINT_ID,
    name: "Runpod",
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
  return endpoint.name === "Runpod" && endpoint.url.startsWith("http://127.0.0.1:");
}

/** `later`: another window does it. Ask again soon, in case that window closes first. */
export type RunpodSyncResult = { problem: string } | { later: true } | undefined;

function problemText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * True when the model of this run is still where it was put, or someone put
 * their own there. Another program can rewrite OpenCode's settings, and the
 * menu can miss a change, while the GPU is being paid for.
 */
async function stillThere(deps: RunpodOpenCodeDeps): Promise<boolean> {
  const info = await deps.endpoint();
  if (!info) {
    return true;
  }
  const entry = await deps.saved();
  if (!entry) {
    // The window that added it puts it back.
    return !info.mine;
  }
  if (entry !== "other" && isOurs(entry) && entry.models.includes(info.model) && !(await deps.listed(info.model))) {
    await deps.showNewModels(info.model);
  }
  return true;
}

/** `readyRun` is the run whose model answers now, or null when none does. */
async function sync(
  readyRun: string | null,
  deps: RunpodOpenCodeDeps,
): Promise<RunpodSyncResult> {
  try {
    const added = deps.added.get();
    if (readyRun !== null && added === `off:${readyRun}`) {
      return;
    }
    // The common case, so an ordinary app start never launches OpenCode for this.
    if (readyRun === added && (readyRun === null || (await stillThere(deps)))) {
      return;
    }
    if (readyRun) {
      const info = await deps.endpoint();
      if (!info?.mine) {
        return { later: true };
      }
      const api = await deps.open();
      try {
        const before = (await api.endpoints()).find(({ id }) => id === ENDPOINT_ID);
        // While OpenCode was starting, someone put it back by hand, or took it
        // out for good in another window: theirs to keep.
        if (readyRun === added && (before || (await deps.saved()) || deps.added.get() !== added)) {
          return;
        }
        if (before && !isOurs(before)) {
          return { problem: `OpenCode already has a provider called ${ENDPOINT_ID} that Clupiler didn't add. Rename or remove it first.` };
        }
        deps.added.set(`adding:${readyRun}`);
        // Every run has a new key, so this is saved even when the address is the same.
        await api.saveEndpoint(wantedEndpoint(info), info.key, before);
      } finally {
        await api.close();
      }
      await deps.showNewModels(info.model);
      deps.added.set(readyRun);
      return;
    }
    const api = await deps.open();
    try {
      // The user may have put their own in its place since.
      const there = (await api.endpoints()).find(({ id }) => id === ENDPOINT_ID);
      if (there && !isOurs(there)) {
        deps.added.set(null);
        return;
      }
      await api.removeEndpoint(ENDPOINT_ID);
      deps.added.set(null);
    } finally {
      await api.close();
    }
    await deps.dropModels(ENDPOINT_ID);
  } catch (cause) {
    return { problem: problemText(cause) };
  }
  return;
}

let queue: Promise<unknown> = Promise.resolve();

/** One change at a time, over all windows: they share the settings file and the saved mark. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const result = queue.then(() => (locks ? locks.request("monocode:runpod:opencode", work) : work()));
  queue = result.catch(() => {});
  return result;
}

/** The user removes an entry in Settings. The rented model then stays out until the next run. */
export function removeByHand(
  id: string,
  remove: () => Promise<void>,
  added: RunpodOpenCodeDeps["added"] = appRunpodOpenCodeDeps.added,
): Promise<void> {
  return inTurn(async () => {
    await remove();
    const run = id === ENDPOINT_ID ? added.get() : null;
    if (run) {
      added.set(`off:${run.replace(/^(adding|off):/, "")}`);
    }
  });
}

export function syncRunpodModel(
  readyRun: string | null,
  deps: RunpodOpenCodeDeps = appRunpodOpenCodeDeps,
): Promise<RunpodSyncResult> {
  return inTurn(() => sync(readyRun, deps));
}
