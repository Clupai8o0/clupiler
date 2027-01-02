import { useState, useSyncExternalStore } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { USAGE_CHIP_CLASSES, type UsageChipVariant } from "../../../app/shell/UsageProviderChip";
import { Modal } from "../../../shared/ui/Modal";
import { aboutLeft, runProgress, runRate } from "../model/runpodProgress";
import { openRunpodProgress } from "../model/runpodProgressView";
import { runpodView, subscribeRunpod } from "../model/runpodStore";
import { isOn, money, offText, runpodTrouble, timeLeft, turnOffAt, useRunpodClock } from "../model/runpodView";
import "./runpod.css";

/** Nothing else can say this: without a readable file there is no card and no run to show it on. */
function Trouble({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <Modal title="Runpod" size="sm" onClose={onClose}>
      <div className="runpod-surface space-y-4 p-5" data-runpod-trouble="">
        <p role="alert" className="runpod-warning">{text}</p>
        <button type="button" onClick={() => void openUrl("https://www.runpod.io/console/pods")}>Open runpod.io</button>
      </div>
    </Modal>
  );
}

export function RunpodChip({ variant = "footer", onOpenChat }: {
  variant?: UsageChipVariant;
  onOpenChat: (chat: string) => void;
}) {
  const view = useSyncExternalStore(subscribeRunpod, runpodView, runpodView);
  const { snapshot } = view;
  const trouble = runpodTrouble(view);
  const [reading, setReading] = useState(false);
  if (reading && !trouble) {
    // It passed. The next one waits for a click again.
    setReading(false);
  }
  const { now, quote, spent } = useRunpodClock(snapshot, true, 15_000);

  const runs = snapshot?.runs ?? [];
  const run = runs[0] ?? null;
  let label = "Runpod cost ready";
  let detail = "";
  let title = "Open the chat to start it";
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
  } else if (!quote?.chat) {
    if (!trouble) {
      return null;
    }
    label = "Runpod problem";
    title = trouble;
  }

  function open() {
    if (isOn(run)) {
      openRunpodProgress(run.id);
    } else if (quote?.chat) {
      onOpenChat(quote.chat);
    } else {
      setReading(true);
    }
  }

  return (
    <>
      <button type="button" className={`${USAGE_CHIP_CLASSES[variant]} runpod-chip`}
        data-runpod-chip="" title={title} aria-haspopup={isOn(run) || !quote?.chat ? "dialog" : undefined}
        onClick={open}>
        <span>{label}</span>
        {detail && <span> · {detail}</span>}
      </button>
      {reading && trouble && <Trouble text={trouble} onClose={() => setReading(false)} />}
    </>
  );
}
