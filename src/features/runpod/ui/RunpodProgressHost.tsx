import { useEffect, useSyncExternalStore } from "react";
import { LAYER } from "../../../shared/lib/layers";
import { minimiseRunpodProgress, openRunpodProgress, runpodDialog, subscribeRunpodProgress } from "../model/runpodProgressView";
import { runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { isOn, snapshotOffset } from "../model/runpodView";
import { RunpodChip } from "./RunpodChip";
import { RunpodModal } from "./RunpodModal";

type Props = {
  footerHidden: boolean;
  runpodViewOpen: boolean;
  onOpenRunpod: () => void;
};

export function RunpodProgressHost({ footerHidden, runpodViewOpen, onOpenRunpod }: Props) {
  const { snapshot, menuProblem } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const open = useSyncExternalStore(subscribeRunpodProgress, runpodDialog, runpodDialog);
  const run = snapshot?.run ?? null;
  const on = isOn(run);
  const showing = open && "run" in open && on && run.id === open.run;
  const card = open && "chat" in open ? snapshot?.quotes.find((quote) => quote.chat === open.chat) : undefined;

  useEffect(() => {
    const timer = setTimeout(startRunpod, 2000);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    // A stopped run or quote can expire with neither chat nor footer open.
    snapshotOffset(snapshot);
  }, [snapshot]);
  useEffect(() => {
    if (open && "starting" in open) {
      if (run?.quote.id === open.starting) {
        openRunpodProgress(run.id);
      } else if (!snapshot?.quotes.some((quote) => quote.id === open.starting)) {
        minimiseRunpodProgress();
      }
    } else if (open && !showing && !card) {
      minimiseRunpodProgress();
    }
  }, [open, showing, card, snapshot, run]);

  if (snapshot && card) {
    return <RunpodModal key={card.id} snapshot={snapshot} quote={card} menuProblem={menuProblem} onOpenRunpod={onOpenRunpod} />;
  }
  if (!snapshot || !on) {
    return null;
  }
  if (showing) {
    return <RunpodModal key={run.id} snapshot={snapshot} run={run} menuProblem={menuProblem} onOpenRunpod={onOpenRunpod} />;
  }
  if (footerHidden && !runpodViewOpen) {
    return (
      <div className="runpod-pill" data-runpod-pill="" style={{ zIndex: LAYER.peek }}>
        <RunpodChip variant="inset" onOpen={onOpenRunpod} />
      </div>
    );
  }
  return null;
}
