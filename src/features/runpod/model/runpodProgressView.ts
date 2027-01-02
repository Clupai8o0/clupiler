import { refreshRunpod, runpodView } from "./runpodStore";

const listeners = new Set<() => void>();
type Dialog = { run: string } | { chat: string } | { starting: string };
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

export function openRunpodDetails(chat: string) {
  show({ chat });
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

export function openRunpodProgress(expectedId?: string) {
  const run = runpodView().snapshot?.runs.find((item) => expectedId === undefined || item.id === expectedId);
  if (!run) {
    return;
  }
  show({ run: run.id });
}

export function minimiseRunpodProgress() {
  show(null);
}
