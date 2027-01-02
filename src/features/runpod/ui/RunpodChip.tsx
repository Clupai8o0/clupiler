import { useSyncExternalStore } from "react";
import { USAGE_CHIP_CLASSES, type UsageChipVariant } from "../../../app/shell/UsageProviderChip";
import { aboutLeft, runProgress } from "../model/runpodProgress";
import { openRunpodProgress } from "../model/runpodProgressView";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { isOn, money, offText, timeLeft, useRunpodClock } from "../model/runpodView";
import "./runpod.css";

export function RunpodChip({ variant = "footer", onOpen }: {
  variant?: UsageChipVariant;
  onOpen: () => void;
}) {
  const { snapshot } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const { now, spent } = useRunpodClock(snapshot, true, 15_000);

  const run = snapshot?.run ?? null;
  let label = "Runpod cost ready";
  let detail = "";
  let title = "Review the cost on the Runpod page before starting.";
  if (isOn(run)) {
    const { phase } = run;
    const { headline, stages, percent, left } = runProgress(run, now);
    label = phase === "noStock" ? "GPU sold out" : `GPU ${money(spent)}`;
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
    title = `Runpod · ${headline} · Spent ${money(spent)} of ${money(run.limitUsd)}`;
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
