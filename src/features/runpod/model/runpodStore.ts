import { onRunpodChanged, runpodState, type RunpodSnapshot } from "./runpodApi";
import { tellRunpodChats } from "./runpodNotices";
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
/** The run OpenCode should have now. Undefined: not asked yet. */
let wanted: string | null | undefined;
/** OpenCode is started for each try, so a failing one waits. */
const RETRY_MS = 60_000;
/** Another window does it. Asking costs nothing, and that window may close first. */
const LATER_MS = 5_000;
/** While a model is on: whether it is still in OpenCode's settings and the menu. */
const CHECK_MS = 60_000;
let retry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function set(next: Partial<RunpodView>) {
  view = { ...view, ...next };
  listeners.forEach((listener) => listener());
}

function readyRun(snapshot: RunpodSnapshot): string | null {
  const { run } = snapshot;
  return run?.phase === "ready" && run.quote.setup.kind !== "image" ? run.id : null;
}

async function sync(run: string | null) {
  wanted = run;
  clearTimeout(retry);
  const result = await syncRunpodModel(run);
  if (wanted !== run) {
    return;
  }
  const problem = result && "problem" in result ? result.problem : null;
  if (result) {
    clearTimeout(retry);
    retry = setTimeout(() => void sync(run), problem === null ? LATER_MS : RETRY_MS);
  } else if (run !== null) {
    clearTimeout(retry);
    retry = setTimeout(() => void sync(run), CHECK_MS);
  }
  if (view.menuProblem !== problem) {
    set({ menuProblem: problem });
  }
}

function apply(snapshot: RunpodSnapshot) {
  if (view.snapshot && snapshot.rev < view.snapshot.rev) {
    return;
  }
  set({ snapshot, error: null });
  tellRunpodChats(snapshot);
  const run = readyRun(snapshot);
  if (run !== wanted) {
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
    // The page then tries again when it is opened, and shows what there is until then.
    started = false;
    return refreshRunpod();
  });
}

export function subscribeRunpod(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const runpodView = (): RunpodView => view;
