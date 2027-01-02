import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { powerTimer } from "../../power/model/powerTimers";
import { runpodWatch } from "./runpodApi";
import { refreshRunpod, type RunpodView } from "./runpodStore";
import { isOn, runRate } from "./runpodProgress";
import type {
  RunpodAsk, RunpodGpuChoice, RunpodPhase, RunpodQuote, RunpodRun, RunpodSnapshot,
} from "./runpodApi";

export { isOn };

/** What is wrong outside any one run: Runpod's file can't be read, or an old model is stuck in the menu. */
export function runpodTrouble({ error, menuProblems }: RunpodView): string | null {
  if (error) {
    return error;
  }
  for (const [key, problem] of menuProblems) {
    if (key === "storage" || key.startsWith("remove:")) {
      return `Couldn't tidy the model menu. ${problem}`;
    }
  }
  return null;
}

export function money(usd: number) {
  return `$${usd.toFixed(2)}`;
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

// Opening a chat from the chip must not restart the lifetime of a cached quote.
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

// Native calls can finish out of order, even across a minimise and reopen.
// Send one at a time per run, keeping only the latest requested state.
const pendingWatches = new Map<string, { on: boolean }>();

async function setWatch(runId: string, on: boolean) {
  const pending = pendingWatches.get(runId);
  if (pending) {
    pending.on = on;
    return;
  }
  const target = { on };
  pendingWatches.set(runId, target);
  do {
    on = target.on;
    try {
      await runpodWatch(on, runId);
    } catch {
      if (on && target.on) {
        void refreshRunpod();
      }
    }
  } while (target.on !== on);
  pendingWatches.delete(runId);
}

/** Only the visible run needs fast readings. */
export function useRunpodWatch(runId: string | null) {
  useEffect(() => {
    if (!runId) {
      return;
    }
    void setWatch(runId, true);
    return () => { void setWatch(runId, false); };
  }, [runId]);
}

export function useRunpodClock(snapshot: RunpodSnapshot | null, active: boolean, interval: number) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const previous = useRef(new Map<string, Reading>());
  const on = !!snapshot?.runs.length;
  const offset = snapshotOffset(snapshot);
  const now = Date.now() / 1000 - offset;
  // As each price expires the chip can point to a different chat.
  const quote = !on ? snapshot?.quotes.find((card) => card.chat && now < card.expiresAt) : undefined;
  const expiry = quote ? quote.expiresAt + offset : null;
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
  return { now, quote, spent: (run: RunpodRun) => readings.get(run.id)?.spentUsd ?? run.spentUsd };
}

// When a card disappears, another can slide under the same pointer. Arm the
// whole group together without remounting the password field on refresh.
export function useCardGuard<T extends RunpodAsk>(snapshot: RunpodSnapshot, quote: RunpodQuote | undefined, asks: T[]) {
  const [answered, setAnswered] = useState<string[]>([]);
  const [armed, setArmed] = useState(false);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const offset = snapshotOffset(snapshot);
  const deadline = (card: RunpodAsk | RunpodQuote) => (card.expiresAt + offset) * 1000;
  const expired = (card: RunpodAsk | RunpodQuote) => Date.now() >= deadline(card);
  const visible = asks.filter((ask) => !answered.includes(ask.id) && !expired(ask));
  const order = [quote?.id, ...visible.map((ask) => ask.id)].join(",");
  const next = Math.min(quote && !expired(quote) ? deadline(quote) : Infinity, ...visible.map(deadline));

  useLayoutEffect(() => {
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), 500);
    return () => clearTimeout(timer);
  }, [order]);
  useEffect(() => {
    if (Number.isFinite(next)) {
      const timer = setTimeout(tick, Math.ceil(next - Date.now()));
      return () => clearTimeout(timer);
    }
  }, [next]);

  function dismiss(id: string) {
    // The snapshot that removes the request may arrive after the answer.
    setAnswered((ids) => [...ids.filter((old) => asks.some((ask) => ask.id === old)), id]);
  }
  return { armed, expired, visible, dismiss };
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
