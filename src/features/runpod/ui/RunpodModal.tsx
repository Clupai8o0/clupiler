import { useEffect, useState, type KeyboardEvent } from "react";
import { Modal } from "../../../shared/ui/Modal";
import type { RunpodQuote, RunpodRun, RunpodSnapshot } from "../model/runpodApi";
import { minimiseRunpodProgress } from "../model/runpodProgressView";
import { useRunpodClock, useRunpodWatch } from "../model/runpodView";
import { LiveRun } from "./LiveRun";
import { CostCard } from "./CostCard";
import "./runpod.css";

type Props = {
  snapshot: RunpodSnapshot;
  menuProblem: string | null;
  onOpenRunpod: () => void;
} & ({ run: RunpodRun; quote?: never } | { run?: never; quote: RunpodQuote });

function keepTabInside(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab") {
    return;
  }
  const items = event.currentTarget.querySelectorAll<HTMLElement>(":is(button, input, textarea, select):not(:disabled)");
  const first = items[0];
  const last = items[items.length - 1];
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function RunpodModal({ snapshot, run, quote, menuProblem, onOpenRunpod }: Props) {
  const [opener] = useState(() => document.activeElement);
  const { now, spent } = useRunpodClock(snapshot, true, 1000);
  useRunpodWatch(true);
  useEffect(() => () => {
    if (document.activeElement === document.body && opener instanceof HTMLElement) {
      // The floating button is mounted again after minimising.
      const target = opener.isConnected ? opener : document.querySelector<HTMLElement>("[data-runpod-pill] button");
      target?.focus({ preventScroll: true });
    }
  }, [opener]);

  function openPage() {
    minimiseRunpodProgress();
    onOpenRunpod();
  }

  return (
    <Modal title="Runpod" size="md" fitViewport minimalHeader hideClose onClose={minimiseRunpodProgress}>
      <div className="runpod-surface runpod-modal space-y-4 p-5" data-runpod-modal="" onKeyDown={keepTabInside}>
        <header className="flex items-center justify-between gap-3">
          <button type="button" className="runpod-link" onClick={openPage}>Open Runpod page</button>
          <button type="button" autoFocus onClick={minimiseRunpodProgress}>Minimise</button>
        </header>
        {quote ? <CostCard quote={quote} snapshot={snapshot} /> : (
          <LiveRun run={run} now={now} spent={spent} selfStopProven={snapshot.selfStopProven}
            unsure={Boolean(snapshot.problem)} menuProblem={menuProblem} localUrl={snapshot.localUrl} />
        )}
        {snapshot.problem && <p className="runpod-warning">{snapshot.problem}</p>}
      </div>
    </Modal>
  );
}
