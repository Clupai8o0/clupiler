// Only ids go here. Never store addresses, credentials or model prompts.
export const LEGACY_PROVIDER = "clupiler-runpod";
const ADDED_KEY = "monocode.runpod.opencode";
const PREFIX = ADDED_KEY + ":";

function key(id: string) {
  return id === LEGACY_PROVIDER ? ADDED_KEY : PREFIX + id;
}

export function rentedProvider(id: string) {
  return id === LEGACY_PROVIDER || id.startsWith(LEGACY_PROVIDER + "-");
}

export function markedRun(value: string) {
  return value.replace(/^(adding|off):/, "");
}

export const runpodMarks = {
  get: (id: string) => localStorage.getItem(key(id)),
  set(id: string, value: string | null) {
    if (value === null) {
      localStorage.removeItem(key(id));
    } else {
      localStorage.setItem(key(id), value);
    }
  },
};

/** Includes half-written entries after a crash and the old single-provider mark. */
export function savedRunpodModels() {
  const entries: { id: string; runId: string }[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const name = localStorage.key(i);
    const id = name === ADDED_KEY ? LEGACY_PROVIDER : name?.startsWith(PREFIX) && name.slice(PREFIX.length);
    if (id && rentedProvider(id)) {
      const value = runpodMarks.get(id);
      if (value) {
        entries.push({ id, runId: markedRun(value) });
      }
    }
  }
  return entries;
}

/** Only a listed, app-managed provider counts as chat use. */
export function rentedRun(id: string) {
  if (rentedProvider(id)) {
    try {
      const value = runpodMarks.get(id);
      return value && value === markedRun(value) ? value : undefined;
    } catch {
      // Chat can still work when storage is unavailable.
    }
  }
  return undefined;
}

/** As PAST_RUNS in Rust. */
const PAST_RUNS = 20;
const LEGACY_MODEL = "monocode.runpod.legacyModel:";

type ModelRun = {
  id: string;
  legacyModelKey?: boolean;
  readyAt: number | null;
  quote: { setup: { model: string; kind?: "image" | "text" } };
};

// Old chats saved only the last part of owner/name. Pin the provider supplied
// by Rust only when the old run proves which repository it actually used.
export function rememberLegacyProvider(id: string, run: ModelRun, past: ModelRun[]) {
  const model = run.quote.setup.model;
  const name = model.split("/").pop()!;
  const key = LEGACY_MODEL + name;
  if (localStorage.getItem(key)) {
    return;
  }
  const oldMark = markedRun(runpodMarks.get(LEGACY_PROVIDER) ?? "");
  // Rust marks the last run of the old app. All earlier runs are in past,
  // newest first. A failed start with no ready model never served a chat.
  const history = [run, ...past];
  const last = history.findIndex((item) => item.legacyModelKey || item.id === oldMark);
  // A full list has dropped older runs, which could be the ones the chat used.
  if (last < 0 || past.length >= PAST_RUNS) {
    return;
  }
  const possible = new Set(history.slice(last)
    .filter((item) => (item.readyAt != null || item.id === oldMark) && item.quote.setup.kind !== "image" &&
      item.quote.setup.model.split("/").pop() === name)
    .map((item) => item.quote.setup.model.toLowerCase()));
  if (possible.size === 1 && possible.has(model.toLowerCase())) {
    localStorage.setItem(key, id);
  }
}

export function legacyProvider(name: string) {
  try {
    const provider = localStorage.getItem(LEGACY_MODEL + name);
    return provider && rentedRun(provider) ? provider : undefined;
  } catch {
    return undefined;
  }
}
