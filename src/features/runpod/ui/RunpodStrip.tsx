import { useEffect, useState, useSyncExternalStore } from "react";
import { ChevronRight, X } from "../../../shared/ui/icons";
import { aboutLeft, readyMessage, runProgress } from "../model/runpodProgress";
import { chatRun, openRunpodProgress } from "../model/runpodProgressView";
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
  const run = chatRun(chat) ?? null;
  const shown = useSyncExternalStore(subscribeVisibility, visible, () => false);
  const [dismissed, setDismissed] = useState(false);
  const on = isOn(run);
  const { now, spent } = useRunpodClock(snapshot, shown && on, 1000);
  const expires = run?.phase === "stopped"
    ? ((run.endedAt ?? run.since) + 3600 + snapshotOffset(snapshot)) * 1000 : null;
  const hidden = dismissed || !run || closed.has(run.id);

  useEffect(() => {
    if (hidden || !shown || expires === null || expires <= Date.now()) {
      return;
    }
    const timer = setTimeout(() => setDismissed(true), Math.ceil(expires - Date.now()));
    return () => clearTimeout(timer);
  }, [hidden, shown, expires]);

  if (hidden || !shown || (expires !== null && expires <= Date.now())) {
    return null;
  }
  if (!on) {
    const failed = run.phase === "failed";
    const note = failed && run.note ? run.note : stopText(run);
    return (
      <div className="runpod-strip" data-runpod-strip={run.id}>
        <div className="runpod-summary">
          <span className="runpod-headline" title={note}>{note}</span>
          {!failed && <span>About {money(run.spentUsd)}</span>}
          <button type="button" className="grid size-6 place-items-center rounded-md"
            aria-label="Close Runpod notice" onClick={() => {
              closed.add(run.id);
              setDismissed(true);
            }}>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
    );
  }

  const progress = runProgress(run, now);
  const ready = run.phase === "ready";
  const headline = ready ? readyMessage(run) : progress.headline;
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
          {run.phase !== "stopping" && run.phase !== "noStock" && run.phase !== "queued" && (
            <span className="runpod-off">off in {timeLeft(run, now)}{ready && run.offWhy === "quiet" && " if unused"}</span>
          )}
          <ChevronRight aria-hidden className="size-3.5 shrink-0" strokeWidth={1.75} />
        </span>
      </button>
    </div>
  );
}
