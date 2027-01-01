import { useEffect, useSyncExternalStore } from "react";
import { USAGE_CHIP_CLASSES, type UsageChipVariant } from "../../../app/shell/UsageProviderChip";
import { runpodView, startRunpod, subscribeRunpod } from "../model/runpodStore";
import { isOn, money, offText, stageText, timeLeft, useRunpodClock } from "../model/runpodView";
import "./runpod.css";

export function RunpodChip({ variant = "footer", onOpen }: {
  variant?: UsageChipVariant;
  onOpen: () => void;
}) {
  const { snapshot } = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const { now, spent } = useRunpodClock(snapshot, true, 15_000);
  useEffect(() => {
    const timer = setTimeout(startRunpod, 2000);
    return () => clearTimeout(timer);
  }, []);

  const run = snapshot?.run ?? null;
  let label = "Runpod cost ready";
  let detail = "";
  let title = "Review the cost on the Runpod page before starting.";
  if (isOn(run)) {
    const { phase } = run;
    const stage = stageText(phase, run.progress);
    label = phase === "noStock" ? "GPU sold out" : `GPU ${money(spent)}`;
    if (phase === "ready") {
      detail = `${timeLeft(run, now)} left`;
    } else if (phase !== "noStock") {
      detail = phase === "stopping" ? "turning off" : phase === "queued" ? "queued" : "loading";
    }
    title = `Runpod · ${stage} · Spent ${money(spent)} of ${money(run.limitUsd)}`;
    if (phase === "ready") {
      title += ` · ${offText(run, now)}`;
    }
  } else if (!snapshot?.quote || now >= snapshot.quote.expiresAt) {
    return null;
  }

  return (
    <button type="button" className={`${USAGE_CHIP_CLASSES[variant]} runpod-chip`}
      data-runpod-chip="" title={title} onClick={onOpen}>
      <span>{label}</span>
      {detail && <span> · {detail}</span>}
    </button>
  );
}
