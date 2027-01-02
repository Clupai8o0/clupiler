import { useEffect, useState, type KeyboardEvent } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { runpodStopAll, type RunpodQuote, type RunpodRun, type RunpodSnapshot } from "../model/runpodApi";
import { distinctModelName } from "../model/runpodProgress";
import { minimiseRunpodProgress, openRunpodProgress } from "../model/runpodProgressView";
import { useRunpodAction, useRunpodClock, useRunpodWatch } from "../model/runpodView";
import { LiveRun } from "./LiveRun";
import { CostCard } from "./CostCard";
import "./runpod.css";

type Props = {
  snapshot: RunpodSnapshot;
  menuProblem: string | null;
  pageOpen?: boolean;
  onOpenRunpod: () => void;
} & ({ run: RunpodRun; quote?: never } | { run?: never; quote: RunpodQuote });

function keepTabInside(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab") {
    return;
  }
  const items = event.currentTarget.querySelectorAll<HTMLElement>(":is(button, input, textarea, select):not(:disabled, [tabindex='-1'])");
  const first = items[0];
  const last = items[items.length - 1];
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

function StopAll({ count }: { count: number }) {
  const [asking, setAsking] = useState(false);
  const [sent, setSent] = useState(false);
  const { perform, pending, error } = useRunpodAction();
  if (!asking || sent) {
    return (
      <button type="button" data-runpod-stop-all="" disabled={sent}
        onClick={() => setAsking(true)}>{sent ? "Turning off…" : "Stop all"}</button>
    );
  }
  return (
    <div className="runpod-actions">
      <span>Turn off all {count} runs?</span>
      <button type="button" data-runpod-stop-all-confirm="" disabled={pending}
        onClick={() => perform(async () => {
          await runpodStopAll();
          setSent(true);
        })}>Yes, stop all</button>
      <button type="button" disabled={pending} onClick={() => setAsking(false)}>Cancel</button>
      {error && <p className="runpod-error" role="alert">{error}</p>}
    </div>
  );
}

function RunTabs({ runs, selected }: { runs: RunpodRun[]; selected: string }) {
  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = runs.length;
    const next = event.key === "ArrowRight" ? (index + 1) % count
      : event.key === "ArrowLeft" ? (index + count - 1) % count
      : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : -1;
    if (next >= 0) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next].focus();
      openRunpodProgress(runs[next].id);
    }
  }
  return (
    <div role="tablist" className="runpod-tabs" aria-label="Runpod runs">
      {runs.map((item, index) => {
        const name = distinctModelName(item, runs);
        return (
          <button key={item.id} type="button" role="tab" data-runpod-tab={item.id}
            id={`runpod-tab-${item.id}`} aria-controls={`runpod-panel-${item.id}`}
            tabIndex={item.id === selected ? 0 : -1} aria-selected={item.id === selected}
            title={item.quote.setup.model} onClick={() => openRunpodProgress(item.id)}
            onKeyDown={(event) => move(event, index)}>
            {name}
          </button>
        );
      })}
    </div>
  );
}

export function RunpodModal({ snapshot, run, quote, menuProblem, pageOpen, onOpenRunpod }: Props) {
  const [opener] = useState(() => document.activeElement);
  const { now, spent } = useRunpodClock(snapshot, !!run, 1000);
  const many = !!run && snapshot.runs.length > 1;
  useRunpodWatch(!!run && !pageOpen, run?.id ?? null);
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
        <header className="flex flex-wrap items-center justify-between gap-3">
          <button type="button" className="runpod-link" onClick={openPage}>Open Runpod page</button>
          {many && <StopAll key={snapshot.runs.map((item) => item.id).join(",")} count={snapshot.runs.length} />}
          <button type="button" autoFocus onClick={minimiseRunpodProgress}>Minimise</button>
        </header>
        {quote ? <CostCard quote={quote} snapshot={snapshot} /> : (
          <>
            {many && <RunTabs runs={snapshot.runs} selected={run.id} />}
            {snapshot.runs.map((item) => (
              <div key={item.id} role={many ? "tabpanel" : undefined} hidden={item.id !== run.id}
                id={`runpod-panel-${item.id}`} aria-labelledby={many ? `runpod-tab-${item.id}` : undefined}>
                {item.id === run.id && <LiveRun run={run} now={now} spent={spent(run)}
                  unsure={Boolean(snapshot.problem)} menuProblem={menuProblem} />}
              </div>
            ))}
          </>
        )}
        {snapshot.problem && <p className="runpod-warning">{snapshot.problem}</p>}
      </div>
    </Modal>
  );
}
