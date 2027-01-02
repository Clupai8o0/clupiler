import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { runpodStopAll, type RunpodRun, type RunpodSnapshot } from "../model/runpodApi";
import { distinctModelName } from "../model/runpodProgress";
import { minimiseRunpodProgress, openRunId, openRunpodProgress } from "../model/runpodProgressView";
import { isOn, useRunpodAction, useRunpodClock, useRunpodWatch } from "../model/runpodView";
import { LiveRun } from "./LiveRun";
import "./runpod.css";

type Props = {
  snapshot: RunpodSnapshot;
  menuProblem: string | null;
  run: RunpodRun;
  replacing?: string[];
  onOpenChat: (chat: string) => void;
};

function keepTabInside(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "Tab") {
    return;
  }
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
    ":is(button, summary):not(:disabled, [tabindex='-1'])",
  )).filter((item) => !item.closest("[hidden]"));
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

export function RunpodModal({ snapshot, run, replacing = [], menuProblem, onOpenChat }: Props) {
  const [opener] = useState(() => document.activeElement);
  const minimise = useRef<HTMLButtonElement>(null);
  const live = isOn(run);
  const { now, spent } = useRunpodClock(snapshot, live, 1000);
  const runs = [...snapshot.runs, ...snapshot.past.filter((item) => item.id === run.id || replacing.includes(item.id))];
  const liveIds = snapshot.runs.map((item) => item.id).join(",");
  const many = runs.length > 1;
  const chat = run.chat;
  useRunpodWatch(live ? run.id : null);
  useLayoutEffect(() => {
    // Closing a tab can remove the focused control along with it.
    if (document.activeElement === document.body) {
      minimise.current?.focus({ preventScroll: true });
    }
  }, [many, run.id, liveIds]);
  useEffect(() => () => {
    if (document.activeElement === document.body && opener instanceof HTMLElement) {
      // The floating button is mounted again after minimising.
      const target = opener.isConnected ? opener : document.querySelector<HTMLElement>("[data-runpod-pill] button");
      target?.focus({ preventScroll: true });
    }
  }, [opener]);

  function openChat(id: string, from?: string) {
    // A price can arrive after the user minimised or picked another run.
    if (!from || openRunId() === from) {
      minimiseRunpodProgress();
      onOpenChat(id);
    }
  }

  return (
    <Modal title="Runpod" size="md" fitViewport minimalHeader hideClose onClose={minimiseRunpodProgress}>
      <div className="runpod-surface runpod-modal space-y-4 p-5" data-runpod-modal="" onKeyDown={keepTabInside}>
        <header className="flex flex-wrap items-center justify-between gap-3">
          {chat && (
            <button type="button" className="runpod-link" data-runpod-open-chat=""
              onClick={() => openChat(chat)}>Open chat</button>
          )}
          {snapshot.runs.length > 1 && (
            <StopAll key={liveIds} count={snapshot.runs.length} />
          )}
          <button type="button" className="ml-auto" ref={minimise} autoFocus onClick={minimiseRunpodProgress}>Minimise</button>
        </header>
        {many && <RunTabs runs={runs} selected={run.id} />}
        {runs.map((item) => (
          <div key={item.id} role={many ? "tabpanel" : undefined} hidden={item.id !== run.id}
            id={`runpod-panel-${item.id}`} aria-labelledby={many ? `runpod-tab-${item.id}` : undefined}>
            {(item.id === run.id || replacing.includes(item.id)) && (
              <LiveRun run={item} now={now} spent={spent(item)} unsure={Boolean(snapshot.problem)}
                menuProblem={menuProblem} onOpenChat={(chat) => openChat(chat, item.id)} />
            )}
          </div>
        ))}
        {snapshot.problem && <p role="alert" className="runpod-warning">{snapshot.problem}</p>}
      </div>
    </Modal>
  );
}
