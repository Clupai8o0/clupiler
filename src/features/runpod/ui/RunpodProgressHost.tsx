import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { LAYER } from "../../../shared/lib/layers";
import {
  minimiseRunpodProgress, openRunpodProgress, progressRun, runpodDialog, subscribeRunpodProgress,
} from "../model/runpodProgressView";
import { runpodTrouble, runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { snapshotOffset } from "../model/runpodView";
import { RunpodChip } from "./RunpodChip";
import { RunpodModal } from "./RunpodModal";

type Props = {
  footerHidden: boolean;
  onOpenChat: (chat: string) => void;
};

export function RunpodProgressHost({ footerHidden, onOpenChat }: Props) {
  const view = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const { snapshot, menuProblems } = view;
  const open = useSyncExternalStore(subscribeRunpodProgress, runpodDialog, runpodDialog);
  const previous = useRef<string[]>([]);
  const runs = snapshot?.runs ?? [];
  const dialog = open && "run" in open ? open : null;
  let run = dialog ? progressRun(snapshot, dialog.run, dialog.replacing) : undefined;
  if (dialog && !run) {
    // Pick the next tab before rendering so an outstanding price check stays mounted.
    const before = previous.current;
    const next = before.slice(before.indexOf(dialog.run) + 1).find((id) => runs.some((item) => item.id === id));
    run = runs.find((item) => item.id === next) ?? runs[0]
      ?? snapshot?.past.find((item) => dialog.replacing.includes(item.id));
  }

  useEffect(() => {
    const timer = setTimeout(startRunpod, 2000);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    // A stopped run or quote can expire with neither chat nor footer open.
    snapshotOffset(snapshot);
  }, [snapshot]);
  useLayoutEffect(() => {
    previous.current = runs.map(({ id }) => id);
    if (open && "starting" in open) {
      const started = runs.find((item) => item.quote.id === open.starting);
      if (started) {
        openRunpodProgress(started.id);
      } else if (!snapshot?.quotes.some((quote) => quote.id === open.starting)) {
        minimiseRunpodProgress();
      }
    } else if (open && run && run.id !== open.run) {
      openRunpodProgress(run.id);
    } else if (open && !run) {
      minimiseRunpodProgress();
    }
  }, [open, snapshot, run, runs]);

  if (snapshot && run && dialog) {
    return <RunpodModal snapshot={snapshot} run={run} replacing={dialog.replacing}
      menuProblem={menuProblems.get(run.id) ?? null} onOpenChat={onOpenChat} />;
  }
  if (footerHidden && (runs.length || runpodTrouble(view))) {
    return (
      <div className="runpod-pill" data-runpod-pill="" style={{ zIndex: LAYER.peek }}>
        <RunpodChip variant="inset" onOpenChat={onOpenChat} />
      </div>
    );
  }
  return null;
}
