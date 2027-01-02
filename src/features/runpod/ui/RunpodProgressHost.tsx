import { useEffect, useRef, useSyncExternalStore } from "react";
import { LAYER } from "../../../shared/lib/layers";
import { minimiseRunpodProgress, openRunpodProgress, runpodDialog, subscribeRunpodProgress } from "../model/runpodProgressView";
import { runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { snapshotOffset } from "../model/runpodView";
import { RunpodChip } from "./RunpodChip";
import { RunpodModal } from "./RunpodModal";

type Props = {
  footerHidden: boolean;
  runpodViewOpen: boolean;
  onOpenRunpod: () => void;
};

export function RunpodProgressHost({ footerHidden, runpodViewOpen, onOpenRunpod }: Props) {
  const { snapshot, menuProblems } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const open = useSyncExternalStore(subscribeRunpodProgress, runpodDialog, runpodDialog);
  const previous = useRef<string[]>([]);
  const runs = snapshot?.runs ?? [];
  const run = open && "run" in open ? runs.find((item) => item.id === open.run) : undefined;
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
    const before = previous.current;
    previous.current = runs.map(({ id }) => id);
    if (open && "starting" in open) {
      const started = runs.find((item) => item.quote.id === open.starting);
      if (started) {
        openRunpodProgress(started.id);
      } else if (!snapshot?.quotes.some((quote) => quote.id === open.starting)) {
        minimiseRunpodProgress();
      }
    } else if (open && "run" in open && !run && runs.length) {
      const next = before.slice(before.indexOf(open.run) + 1).find((id) => runs.some((item) => item.id === id));
      openRunpodProgress(next ?? runs[0].id);
    } else if (open && !run && !card) {
      minimiseRunpodProgress();
    }
  }, [open, card, snapshot, run, runs]);

  if (snapshot && card) {
    return <RunpodModal key={card.id} snapshot={snapshot} quote={card} menuProblem={null} onOpenRunpod={onOpenRunpod} />;
  }
  if (!snapshot || !runs.length) {
    return null;
  }
  if (run) {
    return <RunpodModal snapshot={snapshot} run={run} pageOpen={runpodViewOpen}
      menuProblem={menuProblems.get(run.id) ?? null} onOpenRunpod={onOpenRunpod} />;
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
