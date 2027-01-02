import { buildGuidePrompt, guideOrder, parseGuide, type GuideFile, type ReadingGuide } from "./readingGuide";

export type GuideAsk = (prompt: string, signal: AbortSignal) => Promise<string>;

export type GuideState =
  | { status: "idle" }
  | { status: "writing" }
  | { status: "ready"; guide: ReadingGuide; order: string[]; added: number }
  | { status: "failed"; error: string };

/** A chat's guide as it is kept: the same object until the guide changes. */
export type GuideSnapshot =
  | Exclude<GuideState, { status: "ready" }>
  | { status: "answered"; guide: ReadingGuide; asked: ReadonlySet<string> };

type Entry = {
  controller: AbortController;
  asked: ReadonlySet<string>;
  state: GuideSnapshot;
};

const MAX_GUIDES = 16;

const IDLE: GuideSnapshot = { status: "idle" };
const NO_LIST = "The agent did not send a reading order. Try again.";

// In memory only: a guide costs little to ask for again and goes stale fast.
const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

function tell(key: string): void {
  for (const listener of listeners.get(key) ?? []) {
    listener();
  }
}

/** What a view subscribes to. Any number of diff views can read one chat's. */
export function guideSnapshot(key: string): GuideSnapshot {
  return entries.get(key)?.state ?? IDLE;
}

/** The guide for one view's own list of files. A new object each time: keep it with a memo. */
export function guideFor(snapshot: GuideSnapshot, paths: readonly string[]): GuideState {
  if (snapshot.status !== "answered") {
    return snapshot;
  }
  const { guide, asked } = snapshot;
  return {
    status: "ready",
    guide,
    order: guideOrder(guide, paths),
    added: paths.filter((path) => !asked.has(path)).length,
  };
}

export function guideState(key: string, paths: readonly string[]): GuideState {
  return guideFor(guideSnapshot(key), paths);
}

export function startGuide(key: string, files: readonly GuideFile[], ask: GuideAsk): void {
  if (entries.get(key)?.state.status === "writing") {
    return;
  }
  const paths = files.map((file) => file.path);
  const entry: Entry = {
    controller: new AbortController(),
    asked: new Set(paths),
    state: { status: "writing" },
  };
  // Newest last. Past the limit the oldest goes, and its run with it.
  entries.delete(key);
  entries.set(key, entry);
  for (const old of entries.keys()) {
    if (entries.size <= MAX_GUIDES) {
      break;
    }
    dropGuide(old);
  }
  tell(key);
  const land = (state: Entry["state"]) => {
    // Dropped or asked again since: this answer is nobody's.
    if (entries.get(key) !== entry) {
      return;
    }
    entry.state = state;
    tell(key);
  };
  const failed = (error: unknown) =>
    land({ status: "failed", error: error instanceof Error ? error.message : String(error) });
  let answer: Promise<string>;
  try {
    answer = ask(buildGuidePrompt(files), entry.controller.signal);
  } catch (error) {
    answer = Promise.reject(error);
  }
  // Reading the answer is its own step, so a fault in it is a failed guide too.
  answer
    .then((reply) => parseGuide(reply, paths))
    .then(
      (guide) => land(guide ? { status: "answered", guide, asked: entry.asked } : { status: "failed", error: NO_LIST }),
      failed,
    );
}

export function dropGuide(key: string): void {
  const entry = entries.get(key);
  if (!entry) {
    return;
  }
  entries.delete(key);
  entry.controller.abort();
  tell(key);
}

export function subscribeGuide(key: string, listener: () => void): () => void {
  const set = listeners.get(key) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (!set.size && listeners.get(key) === set) {
      listeners.delete(key);
    }
  };
}

export function resetGuides(): void {
  for (const entry of entries.values()) {
    entry.controller.abort();
  }
  entries.clear();
  listeners.clear();
}
