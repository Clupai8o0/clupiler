import { useSyncExternalStore } from "react";
import { USAGE_CHIP_CLASSES, type UsageChipVariant } from "../../../app/shell/UsageProviderChip";
import { aboutLeft, runProgress, runRate } from "../model/runpodProgress";
import { openRunpodProgress } from "../model/runpodProgressView";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { isOn, money, offText, timeLeft, turnOffAt, useRunpodClock } from "../model/runpodView";
import "./runpod.css";

export function RunpodChip({ variant = "footer", onOpen }: {
  variant?: UsageChipVariant;
  onOpen: () => void;
}) {
  const { snapshot } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const { now, spent } = useRunpodClock(snapshot, true, 15_000);

  const runs = snapshot?.runs ?? [];
  const run = runs[0] ?? null;
  let label = "Runpod cost ready";
  let detail = "";
  let title = "Review the cost on the Runpod page before starting.";
  if (runs.length > 1) {
    const rate = runs.reduce((sum, item) => sum + runRate(item), 0);
    const next = runs.reduce((a, b) => turnOffAt(a) <= turnOffAt(b) ? a : b);
    const waiting = runs.filter(({ phase }) => phase === "noStock" || phase === "queued").length;
    label = waiting ? `${runs.length} models, ${waiting} waiting` : `${runs.length} models on`;
    detail = `${money(rate)}/h · next off in ${timeLeft(next, now)}${next.offWhy === "quiet" ? " if unused" : ""}`;
    title = `Runpod · ${label} · ${detail}`;
  } else if (isOn(run)) {
    const phase = run.stopWanted ? "stopping" : run.phase;
    const { headline, stages, percent, left } = runProgress(run, now);
    label = phase === "noStock" ? "GPU sold out" : `GPU ${money(spent(run))}`;
    if (phase === "ready") {
      const left = `${timeLeft(run, now)} left`;
      detail = run.quote.setup.kind === "image" ? `${headline} · ${left}` : left;
    } else if (phase !== "noStock") {
      const stage = stages.find((stage) => stage.state === "current");
      const name = phase === "storage" ? "making storage" : phase === "queued" ? "queued"
        : phase === "stopping" ? "turning off" : run.warming ? "warming up"
        : stage?.id === "waitingGpu" ? "waiting for a GPU" : stage?.id;
      label = percent === null ? "GPU" : `GPU ${percent}%`;
      detail = [name, aboutLeft(left)].filter(Boolean).join(", ");
    }
    title = `Runpod · ${headline} · Spent ${money(spent(run))} of ${money(run.limitUsd)}`;
    if (phase === "ready") {
      title += ` · ${offText(run, now)}`;
    }
  } else if (!snapshot?.quotes.some((quote) => now < quote.expiresAt)) {
    return null;
  }

  return (
    <button type="button" className={`${USAGE_CHIP_CLASSES[variant]} runpod-chip`}
      data-runpod-chip="" title={title} aria-haspopup={isOn(run) ? "dialog" : undefined}
      onClick={isOn(run) ? () => openRunpodProgress(run.id) : onOpen}>
      <span>{label}</span>
      {detail && <span> · {detail}</span>}
    </button>
  );
}
