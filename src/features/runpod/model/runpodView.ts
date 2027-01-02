import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { powerTimer } from "../../power/model/powerTimers";
import { runpodWatch } from "./runpodApi";
import { refreshRunpod } from "./runpodStore";
import { isOn, runRate } from "./runpodProgress";
import type {
  RunpodGpuChoice, RunpodPhase, RunpodRun, RunpodSetup, RunpodSnapshot,
} from "./runpodApi";

export { isOn };

export function money(usd: number) {
  return `$${usd.toFixed(2)}`;
}

export function validLimit(amount: number, minimum: number) {
  return amount >= minimum && amount <= 500 && Number(amount.toFixed(2)) === amount;
}

export function minutes(value: number) {
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) {
    return `${rest} min`;
  }
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

export function gpuLabel(gpu: RunpodGpuChoice, name = gpu.id) {
  const short = name.replace(/^NVIDIA /i, "").replace(/ Blackwell Server Edition$/i, "");
  return `${gpu.count}x ${short}`;
}

export function setupSaved(setup: RunpodSetup, saved: RunpodSetup[]) {
  // Agent proposals get an id only when saved. The card keeps the original.
  const content = (item: RunpodSetup) => JSON.stringify({ ...item, id: "" });
  return saved.some((item) => (!setup.id || item.id === setup.id) && content(item) === content(setup));
}

const stages: Record<RunpodPhase, string> = {
  storage: "Making storage",
  downloading: "Downloading the model",
  waitingGpu: "Waiting for a GPU",
  noStock: "Sold out right now",
  queued: "In Runpod's queue",
  starting: "Starting",
  loading: "Loading the model",
  ready: "Ready",
  stopping: "Turning off",
  stopped: "Turned off",
  failed: "It didn't work",
};

export function percent(fraction: number) {
  return `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

export function stageText(phase: RunpodPhase, progress: number | null = null) {
  return (phase === "downloading" || phase === "loading") && progress !== null
    ? `${stages.downloading} ${percent(progress)}` : stages[phase];
}

export function stopText(run: RunpodRun) {
  switch (run.stopReason) {
    case "user": return "You turned it off";
    case "quiet": return `Turned off after ${run.quote.setup.quietMinutes} min without use`;
    case "time": return "Time was up";
    case "limit": return "Reached the limit";
    case "runpod": return "Runpod turned it off";
    case "failed": return stages.failed;
    default: return stageText(run.phase);
  }
}

/** Until the model is ready, `offAt` is only the short lease that is pushed back while it loads. */
export function turnOffAt(run: RunpodRun) {
  return run.phase === "ready" ? run.offAt ?? run.endBy : Math.min(run.endBy, run.limitAt ?? Infinity);
}

export function timeLeft(run: RunpodRun, now: number) {
  return minutes(Math.ceil((turnOffAt(run) - now) / 60));
}

export function offText(run: RunpodRun, now: number) {
  const left = timeLeft(run, now);
  if (run.phase !== "ready") {
    return `Turns off in at most ${left}`;
  }
  const why = run.offWhy === "quiet" ? " if unused" : run.offWhy === "limit" ? ", at the limit" : "";
  return `Turns off in ${left}${why}`;
}

type Reading = Pick<RunpodRun, "id" | "spentUsd">;

export function spentNow(run: RunpodRun, snapshotNow: number, now: number, previous?: Reading) {
  const rate = runRate(run);
  const estimate = run.spentUsd + Math.max(0, now - snapshotNow) * rate / 3600;
  // A late snapshot can lag the display by some seconds. Hold the reading until the estimate catches up.
  // A bigger step back is real: a pod that was asked for did not come.
  const lag = previous?.id === run.id ? previous.spentUsd - estimate : 0;
  return lag > 0 && lag <= rate / 30 ? estimate + lag : estimate;
}

// Opening the page from the chip must not restart the lifetime of a cached quote.
const offsets = new WeakMap<RunpodSnapshot, number>();

export function snapshotOffset(snapshot: RunpodSnapshot | null) {
  if (!snapshot) {
    return 0;
  }
  let offset = offsets.get(snapshot);
  if (offset === undefined) {
    offset = Date.now() / 1000 - snapshot.now;
    offsets.set(snapshot, offset);
  }
  return offset;
}

/** Rust tracks the page and each watched run separately per window. */
export function useRunpodWatch(active: boolean, runId?: string | null) {
  useEffect(() => {
    // A quote dialog owns no watch. Only the page omits the id.
    if (runId === null) {
      return;
    }
    if (!active) {
      if (!runId) {
        void runpodWatch(false).catch(() => {});
      }
      return;
    }
    const watch = (on: boolean) => runId ? runpodWatch(on, runId) : runpodWatch(on);
    void watch(true).catch(refreshRunpod);
    return () => { void watch(false).catch(() => {}); };
  }, [active, runId]);
}

export function useRunpodClock(snapshot: RunpodSnapshot | null, active: boolean, interval: number) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const previous = useRef(new Map<string, Reading>());
  const on = !!snapshot?.runs.length;
  const offset = snapshotOffset(snapshot);
  const now = Date.now() / 1000 - offset;
  // The footer can keep showing a price until the last card expires.
  const expiresAt = snapshot?.quotes.reduce((last, card) => Math.max(last, card.expiresAt), 0) ?? 0;
  const expiry = !on && now < expiresAt ? expiresAt + offset : null;
  useEffect(() => {
    if (active && on) {
      return powerTimer(tick, interval, "clock");
    }
  }, [active, on, interval]);
  useEffect(() => {
    if (active && expiry !== null) {
      const timer = setTimeout(tick, Math.ceil(expiry * 1000 - Date.now()));
      return () => clearTimeout(timer);
    }
  }, [active, expiry]);
  const readings = new Map<string, Reading>();
  if (snapshot) {
    for (const run of snapshot.runs) {
      readings.set(run.id, { id: run.id, spentUsd: spentNow(run, snapshot.now, now, previous.current.get(run.id)) });
    }
  }
  useLayoutEffect(() => {
    previous.current = readings;
  }, [readings]);
  return { now, offset, spent: (run: RunpodRun) => readings.get(run.id)?.spentUsd ?? run.spentUsd };
}

/** Mount keyed by card id. A new offer (including a replacement in the same
 * spot) must not take a click aimed at the previous contents. */
export function useCardGuard(expiresAt: number, snapshot: RunpodSnapshot, active = true) {
  const [armed, setArmed] = useState(false);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const deadline = (expiresAt + snapshotOffset(snapshot)) * 1000;
  const expired = () => Date.now() >= deadline;
  useEffect(() => {
    if (!active) {
      setArmed(false);
      return;
    }
    const timer = setTimeout(() => setArmed(true), 500);
    return () => clearTimeout(timer);
  }, [active]);
  useEffect(() => {
    if (active && deadline > Date.now()) {
      const timer = setTimeout(tick, Math.ceil(deadline - Date.now()));
      return () => clearTimeout(timer);
    }
  }, [active, deadline]);
  return { armed: active && armed, expired };
}

export function useRunpodAction() {
  const locked = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function perform(action: () => Promise<unknown>) {
    if (locked.current) {
      return;
    }
    locked.current = true;
    setPending(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      locked.current = false;
      setPending(false);
    }
  }
  return { pending, error, perform };
}
