import { onRunpodChanged, runpodState, type RunpodSnapshot } from "./runpodApi";
import { syncRunpodModel } from "./runpodOpenCode";

export type RunpodView = {
  snapshot: RunpodSnapshot | null;
  /** Why the app could not be asked at all. Runpod's own problems are in `snapshot.problem`. */
  error: string | null;
  /** The model is up, but could not be added to or taken out of the model menu. */
  menuProblem: string | null;
};

const EMPTY: RunpodView = { snapshot: null, error: null, menuProblem: null };

let view = EMPTY;
let started = false;
/** The run last handed to OpenCode. Undefined: not yet, or the last try failed. */
let synced: string | null | undefined;
/** OpenCode is started for each try, so a failing one waits. */
const RETRY_MS = 60_000;
let retryAt = 0;
const listeners = new Set<() => void>();

function set(next: Partial<RunpodView>) {
  view = { ...view, ...next };
  listeners.forEach((listener) => listener());
}

function readyRun(snapshot: RunpodSnapshot): string | null {
  return snapshot.run?.phase === "ready" ? snapshot.run.id : null;
}

async function sync(run: string | null) {
  synced = run;
  const result = await syncRunpodModel(run);
  if (result) {
    synced = undefined;
    retryAt = Date.now() + RETRY_MS;
  }
  set({ menuProblem: result?.problem ?? null });
}

function apply(snapshot: RunpodSnapshot) {
  if (view.snapshot && snapshot.now < view.snapshot.now) {
    return;
  }
  set({ snapshot, error: null });
  const run = readyRun(snapshot);
  if (run !== synced && Date.now() >= retryAt) {
    void sync(run);
  }
}

export async function refreshRunpod(): Promise<void> {
  try {
    apply(await runpodState());
  } catch (cause) {
    set({ error: cause instanceof Error ? cause.message : String(cause) });
  }
}

/** Local only: without a key or a run this makes no network call. */
export function startRunpod(): void {
  if (started) {
    return;
  }
  started = true;
  onRunpodChanged(apply).then(refreshRunpod, () => {
    started = false;
  });
}

export function subscribeRunpod(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const runpodView = (): RunpodView => view;
