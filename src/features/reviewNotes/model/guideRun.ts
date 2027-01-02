import { buildGuidePrompt, guideOrder, parseGuide, type GuideFile, type ReadingGuide } from "./readingGuide";

export type GuideAsk = (prompt: string, signal: AbortSignal) => Promise<string>;

export type GuideState =
  | { status: "idle" }
  | { status: "writing" }
  | { status: "ready"; guide: ReadingGuide; order: string[]; added: number }
  | { status: "failed"; error: string };

type Entry = {
  controller: AbortController;
  asked: ReadonlySet<string>;
  state: GuideState | { status: "answered"; guide: ReadingGuide };
  // The ready states handed out, one per list of files, so each diff view of
  // the chat gets the same one back while its own list is unchanged.
  seen: Map<string, GuideState>;
};

const MAX_SEEN = 8;
const MAX_GUIDES = 16;

const IDLE: GuideState = { status: "idle" };
const NO_LIST = "The agent did not send a reading order. Try again.";

// In memory only: a guide costs little to ask for again and goes stale fast.
const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

function tell(key: string): void {
  for (const listener of listeners.get(key) ?? []) {
    listener();
  }
}

export function guideState(key: string, paths: readonly string[]): GuideState {
  const entry = entries.get(key);
  if (!entry) {
    return IDLE;
  }
  if (entry.state.status !== "answered") {
    return entry.state;
  }
  const joined = paths.join("\n");
  const held = entry.seen.get(joined);
  if (held) {
    return held;
  }
  const { guide } = entry.state;
  const state: GuideState = {
    status: "ready",
    guide,
    order: guideOrder(guide, paths),
    added: paths.filter((path) => !entry.asked.has(path)).length,
  };
  if (entry.seen.size >= MAX_SEEN) {
    entry.seen.delete(entry.seen.keys().next().value!);
  }
  entry.seen.set(joined, state);
  return state;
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
    seen: new Map(),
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
    .then((guide) => land(guide ? { status: "answered", guide } : { status: "failed", error: NO_LIST }), failed);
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
