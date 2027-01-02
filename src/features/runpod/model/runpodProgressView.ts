import { runpodView } from "./runpodStore";

const listeners = new Set<() => void>();
let showing: string | null = null;

// A finished run can still be showing after a start in another chat.
export function chatRun(chat: string) {
  const snapshot = runpodView().snapshot;
  return snapshot?.run?.chat === chat ? snapshot.run : snapshot?.past.find((run) => run.chat === chat);
}

export function subscribeRunpodProgress(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const openRunId = () => showing;

export function openRunpodProgress(expectedId?: string) {
  const run = runpodView().snapshot?.run;
  if (!run || (expectedId !== undefined && expectedId !== run.id)) {
    return;
  }
  showing = run.id;
  listeners.forEach((listener) => listener());
}

export function minimiseRunpodProgress() {
  showing = null;
  listeners.forEach((listener) => listener());
}
