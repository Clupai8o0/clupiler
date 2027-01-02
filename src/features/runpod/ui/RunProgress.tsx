import { Check } from "../../../shared/ui/icons";
import type { RunpodRun } from "../model/runpodApi";
import { runProgress, type Progress, type RunStage } from "../model/runpodProgress";

function duration(stage: RunStage) {
  if (stage.state === "next") {
    return stage.usualSeconds < 60 ? `about ${Math.round(stage.usualSeconds)} s` : `about ${Math.round(stage.usualSeconds / 60)} min`;
  }
  const seconds = stage.tookSeconds;
  if (seconds === null) {
    return "";
  }
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

export function RunSegments({ progress, compact = false }: { progress: Progress; compact?: boolean }) {
  const { stages, headline } = progress;
  const current = stages.findIndex((stage) => stage.state === "current");
  if (current < 0 && (!compact || !stages.every((stage) => stage.state === "done"))) {
    return null;
  }
  const estimated = current >= 0 && !stages[current].measured;
  return (
    <span className="runpod-segments" role={compact ? undefined : "progressbar"}
      aria-hidden={compact || undefined} aria-label={compact ? undefined : "Getting the model ready"}
      aria-valuetext={compact ? undefined : `Step ${current + 1} of ${stages.length}. ${headline}${estimated ? ". Progress is estimated." : ""}`}>
      {stages.map(({ id, fraction }, i) => (
        <span className="runpod-bar" key={id} data-estimated={estimated && i === current || undefined}>
          <span style={{ transform: `scaleX(${fraction})` }} />
        </span>
      ))}
    </span>
  );
}

export function RunProgress({ run, now }: { run: RunpodRun; now: number }) {
  const progress = runProgress(run, now);
  const { title, percent, hint, stages, left } = progress;
  return (
    <div className="runpod-progress space-y-3">
      <div className="space-y-1">
        <h2 className="runpod-title">
          <span aria-live="polite">{title}</span>{percent !== null && ` ${percent}%`}
        </h2>
        {left && <p>Ready in about {left.min === left.max ? left.min : `${left.min} to ${left.max}`} min</p>}
      </div>
      <RunSegments progress={progress} />
      {hint && <p className="runpod-muted">{hint}</p>}
      {run.phase !== "stopping" && (
        <ol className="runpod-timings">
          {stages.map((stage) => (
            <li key={stage.id} aria-current={stage.state === "current" ? "step" : undefined}>
              {stage.state === "done"
                ? <Check aria-hidden className="size-3 text-accent" strokeWidth={2.25} />
                : <span aria-hidden className="runpod-dot" />}
              <span>{stage.label}</span>
              <span>{duration(stage)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
