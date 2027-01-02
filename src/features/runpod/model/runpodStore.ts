import { onRunpodChanged, runpodState, type RunpodSnapshot } from "./runpodApi";
import { LEGACY_PROVIDER, rememberLegacyProvider } from "./runpodEntries";
import { tellRunpodChats } from "./runpodNotices";
import { removeRunpodModel, savedRunpodModels, syncRunpodModel, type RunpodSyncResult } from "./runpodOpenCode";

export type RunpodView = {
  snapshot: RunpodSnapshot | null;
  /** Why the app could not be asked at all. Runpod's own problems are in `snapshot.problem`. */
  error: string | null;
  /** The model is up, but could not be added to or taken out of the model menu. */
  menuProblems: ReadonlyMap<string, string>;
};

const EMPTY: RunpodView = { snapshot: null, error: null, menuProblems: new Map() };

let view = EMPTY;
let started = false;
type MenuTask = {
  runId: string;
  remove?: string;
  provider?: string;
  timer?: ReturnType<typeof setTimeout>;
};
const tasks = new Map<string, MenuTask>();
let ready: Set<string> | undefined;
const listeners = new Set<() => void>();

function set(next: Partial<RunpodView>) {
  view = { ...view, ...next };
  listeners.forEach((listener) => listener());
}

function menuProblem(key: string, problem?: string) {
  if (view.menuProblems.get(key) === problem) {
    return;
  }
  const menuProblems = new Map(view.menuProblems);
  if (problem) {
    menuProblems.set(key, problem);
  } else {
    menuProblems.delete(key);
  }
  set({ menuProblems });
}

async function sync(key: string, task: MenuTask) {
  const current = () => tasks.get(key) === task;
  const result: RunpodSyncResult = task.remove
    ? await removeRunpodModel(task.remove, task.runId)
    : await syncRunpodModel(task.runId, undefined, current, (id) => {
      task.provider = id;
      const snapshot = view.snapshot;
      const run = snapshot?.runs.find((item) => item.id === task.runId);
      if (snapshot && run) {
        rememberLegacyProvider(id, run, snapshot.past);
      }
    });
  if (!current()) {
    return;
  }
  menuProblem(key, result && "problem" in result ? result.problem : undefined);
  if (task.remove && !result) {
    tasks.delete(key);
    return;
  }
  // Another window may close before it adds this model. Otherwise check
  // the menu (or retry a failure) once a minute, separately for each run.
  const delay = result && "later" in result ? 5_000 : 60_000;
  task.timer = setTimeout(() => void sync(key, task), delay);
}

function schedule(key: string, task: MenuTask) {
  const old = tasks.get(key);
  if (old?.runId === task.runId) {
    return;
  }
  clearTimeout(old?.timer);
  tasks.set(key, task);
  void sync(key, task);
}

// Never touch settings before the first successful snapshot. In particular,
// a failed state read at startup doesn't mean the previous runs are over.
function syncMenu(snapshot: RunpodSnapshot) {
  const next = new Set(snapshot.runs.filter((run) => run.phase === "ready" &&
    !run.stopWanted && run.quote.setup.kind !== "image").map((run) => run.id));
  if (ready && ready.size === next.size && [...next].every((id) => ready?.has(id))) {
    return;
  }
  ready = next;
  for (const [key, task] of tasks) {
    if (!task.remove && !next.has(task.runId)) {
      clearTimeout(task.timer);
      tasks.delete(key);
      menuProblem(key);
      // Each window has its own picker. The shared mark might be gone already.
      if (task.provider) {
        schedule("remove:" + task.provider, { remove: task.provider, runId: task.runId });
      }
    }
  }
  for (const runId of next) {
    schedule(runId, { runId });
  }
  try {
    for (const { id, runId } of savedRunpodModels()) {
      const live = tasks.get(runId);
      if (!live) {
        schedule("remove:" + id, { remove: id, runId });
      } else if (id !== LEGACY_PROVIDER) {
        live.provider = id;
      }
    }
    menuProblem("storage");
  } catch (error) {
    ready = undefined;
    menuProblem("storage", String(error));
  }
}

function apply(snapshot: RunpodSnapshot) {
  if (view.snapshot && snapshot.rev < view.snapshot.rev) {
    return;
  }
  set({ snapshot, error: null });
  tellRunpodChats(snapshot);
  syncMenu(snapshot);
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
    // Show what there is, and try again for the updates.
    started = false;
    setTimeout(startRunpod, 60_000);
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

/** What is wrong outside any one run: Runpod's file can't be read, or an old model is stuck in the menu. */
export function runpodTrouble({ error, menuProblems }: RunpodView): string | null {
  if (error) {
    return error;
  }
  for (const [key, problem] of menuProblems) {
    if (key === "storage" || key.startsWith("remove:")) {
      return `Couldn't tidy the model menu. ${problem}`;
    }
  }
  return null;
}
