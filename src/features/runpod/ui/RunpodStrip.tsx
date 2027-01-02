import { useEffect, useReducer, useSyncExternalStore } from "react";
import { ChevronRight, X } from "../../../shared/ui/icons";
import type { RunpodRun } from "../model/runpodApi";
import { aboutLeft, readyMessage, runModelName, runProgress } from "../model/runpodProgress";
import { chatRuns, openRunpodProgress } from "../model/runpodProgressView";
import { runpodView } from "../model/runpodStore";
import { isOn, money, snapshotOffset, stopText, timeLeft, useRunpodClock } from "../model/runpodView";
import { RunSegments } from "./RunProgress";
import "./runpod.css";

const closed = new Set<string>();

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

const visible = () => !document.hidden;

export function RunpodStrip({ chat }: { chat: string }) {
  const { snapshot } = runpodView();
  const shown = useSyncExternalStore(subscribeVisibility, visible, () => false);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const offset = snapshotOffset(snapshot);
  const expires = (run: RunpodRun) => run.phase === "stopped"
    ? ((run.endedAt ?? run.since) + 3600 + offset) * 1000 : Infinity;
  const runs = chatRuns(chat).filter((run) => !closed.has(run.id) && expires(run) > Date.now());
  const { now, spent } = useRunpodClock(snapshot, shown && runs.some(isOn), 1000);
  const nextExpiry = Math.min(...runs.map(expires));
  useEffect(() => {
    if (shown && Number.isFinite(nextExpiry)) {
      const timer = setTimeout(refresh, Math.ceil(nextExpiry - Date.now()));
      return () => clearTimeout(timer);
    }
  }, [shown, nextExpiry]);

  if (!shown || !runs.length) {
    return null;
  }
  return (
    <>
      {runs.slice(0, 2).map((run) => (
        <StripRow key={run.id} run={run} now={now} spent={spent(run)} close={() => {
          closed.add(run.id);
          refresh();
        }} />
      ))}
      {runs.length > 2 && (
        <div className="runpod-strip">
          {isOn(runs[2]) ? (
            <button type="button" data-runpod-more="" aria-haspopup="dialog"
              onClick={() => openRunpodProgress(runs[2].id)}>and {runs.length - 2} more</button>
          ) : <span>and {runs.length - 2} more</span>}
        </div>
      )}
    </>
  );
}

function StripRow({ run, now, spent, close }: {
  run: RunpodRun; now: number; spent: number; close: () => void;
}) {
  if (!isOn(run)) {
    const failed = run.phase === "failed";
    const note = `${runModelName(run)} · ${failed && run.note ? run.note : stopText(run)}`;
    return (
      <div className="runpod-strip" data-runpod-strip={run.id}>
        <div className="runpod-summary">
          {failed ? (
            <button type="button" className="runpod-headline text-left" aria-haspopup="dialog"
              title={note} onClick={() => openRunpodProgress(run.id)}>{note}</button>
          ) : (
            <>
              <span className="runpod-headline" title={note}>{note}</span>
              <span>About {money(run.spentUsd)}</span>
            </>
          )}
          <button type="button" className="grid size-6 place-items-center rounded-md"
            aria-label="Close Runpod notice" onClick={close}>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
    );
  }

  const progress = runProgress(run, now);
  const ready = !run.stopWanted && run.phase === "ready";
  const headline = ready ? readyMessage(run) : `${runModelName(run)} · ${progress.headline}`;
  const speed = run.quote.setup.kind !== "image" && run.live.linked && run.live.running
    ? `${Number(run.live.tokensPerSecond.toFixed(1))} tokens per second` : "";
  const detail = ready ? speed : aboutLeft(progress.left);
  return (
    <div className="runpod-strip" data-runpod-strip={run.id}>
      <button type="button" className="runpod-strip-button" aria-haspopup="dialog" onClick={() => openRunpodProgress(run.id)}>
        <RunSegments progress={progress} compact />
        <span className="runpod-summary">
          <span className="runpod-headline" title={headline}>{headline}</span>
          {detail && <span className="runpod-detail">{detail}</span>}
          <span className="runpod-spend">{money(spent)} of {money(run.limitUsd)}</span>
          {!run.stopWanted && run.phase !== "stopping" && run.phase !== "noStock" && run.phase !== "queued" && (
            <span className="runpod-off">off in {timeLeft(run, now)}{ready && run.offWhy === "quiet" && " if unused"}</span>
          )}
          <ChevronRight aria-hidden className="size-3.5 shrink-0" strokeWidth={1.75} />
        </span>
      </button>
    </div>
  );
}
