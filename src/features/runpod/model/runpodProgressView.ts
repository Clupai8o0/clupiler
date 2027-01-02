import type { RunpodSnapshot } from "./runpodApi";
import { refreshRunpod, runpodView } from "./runpodStore";

const listeners = new Set<() => void>();
type Dialog = { run: string; replacing: string[] } | { starting: string };
let showing: Dialog | null = null;

// Live runs first. A failure can still be waiting to be dismissed.
export function chatRuns(chat: string) {
  const snapshot = runpodView().snapshot;
  return snapshot ? [...snapshot.runs.slice().reverse(), ...snapshot.past].filter((run) => run.chat === chat) : [];
}

export function subscribeRunpodProgress(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const runpodDialog = () => showing;
export const openRunId = () => showing && "run" in showing ? showing.run : null;

function show(dialog: Dialog | null) {
  showing = dialog;
  listeners.forEach((listener) => listener());
}

// The invoke may finish on either side of the event. Only the run made
// from this click should open, never another chat's run.
export function showStartedRun(quoteId: string) {
  const run = runpodView().snapshot?.runs.find((item) => item.quote.id === quoteId);
  if (run) {
    openRunpodProgress(run.id);
  } else {
    show({ starting: quoteId });
    void refreshRunpod();
  }
}

// A failure moves to history, but its chat can still open the log and ask for a fresh price.
export function progressRun(snapshot: RunpodSnapshot | null, id: string, replacing: string[]) {
  return snapshot?.runs.find((run) => run.id === id)
    ?? snapshot?.past.find((run) => run.id === id && (replacing.includes(id) || run.phase === "failed"));
}

// Shutdown can finish before the new price arrives. Keep the selected run
// mounted so a failed price check still has somewhere to show its error.
export function keepForReplacement(id: string, keep: boolean) {
  if (showing && "run" in showing && showing.replacing.includes(id) !== keep) {
    const replacing = keep ? [...showing.replacing, id] : showing.replacing.filter((item) => item !== id);
    show({ ...showing, replacing });
  }
}

export function openRunpodProgress(expectedId?: string) {
  const { snapshot } = runpodView();
  const replacing = showing && "run" in showing ? showing.replacing : [];
  const run = expectedId === undefined ? snapshot?.runs[0] : progressRun(snapshot, expectedId, replacing);
  if (!run) {
    return;
  }
  show({ run: run.id, replacing });
}

export function minimiseRunpodProgress() {
  show(null);
}
