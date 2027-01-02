import type { RunpodPhase, RunpodQuote, RunpodRun, RunpodSetup, RunpodSnapshot } from "./runpodApi";

const labels = {
  downloading: "Downloading",
  waitingGpu: "Waiting for a GPU",
  starting: "Starting",
  loading: "Loading",
};

type StageId = keyof typeof labels;
type Range = { min: number; max: number };
export type RunStage = {
  id: StageId;
  label: string;
  state: "done" | "current" | "next";
  tookSeconds: number | null;
  usualSeconds: number;
  fraction: number;
  measured: boolean;
};

export type Progress = {
  stages: RunStage[];
  title: string;
  headline: string;
  hint: string;
  percent: number | null;
  left: Range | null;
  late: boolean;
};

export function runModelName(run: RunpodRun) {
  // The name vLLM serves and OpenCode lists (pod::served_name).
  return run.quote.setup.model.split("/").pop()!;
}

export function distinctModelName(run: RunpodRun, runs: RunpodRun[]) {
  const name = runModelName(run);
  return runs.some((other) => other.id !== run.id && runModelName(other) === name)
    ? run.quote.setup.model : name;
}

export function readyMessage(run: RunpodRun) {
  return `${runModelName(run)} is ready${run.quote.setup.kind === "image" ? " to make pictures" : ""}`;
}

type ActiveRun = RunpodRun & { phase: Exclude<RunpodPhase, "stopped" | "failed"> };

export function isOn(run: RunpodRun | null): run is ActiveRun {
  return !!run && run.phase !== "stopped" && run.phase !== "failed";
}

export function modelRun(runs: RunpodRun[], setup: RunpodSetup) {
  return runs.find(({ quote }) =>
    (quote.setup.kind ?? "text") === (setup.kind ?? "text") &&
    quote.setup.model.toLowerCase() === setup.model.toLowerCase());
}

// A user can replace a sold-out run with a fresh offer. Agents cannot.
function replaceable(run: RunpodRun) {
  return run.phase === "noStock" && !run.stopWanted && !run.pods.some((pod) => pod.endedAt === null);
}

export function modelOn(runs: RunpodRun[], setup: RunpodSetup) {
  const run = modelRun(runs, setup);
  return !!run && !replaceable(run);
}

export function startProblem({ runs, together }: RunpodSnapshot, quote: RunpodQuote) {
  const existing = modelRun(runs, quote.setup);
  if (existing && !replaceable(existing)) {
    return "Already on";
  }
  if (!existing && runs.length >= 4) {
    return "Four runs are on. Turn one off first.";
  }
  const released = existing && !existing.unseen ? existing.limitUsd : 0;
  const used = Math.max(0, Math.round(together.usedUsd * 100) - Math.round(released * 100));
  if (used + Math.round(quote.limitUsd * 100) > Math.round(together.limitUsd * 100)) {
    return "This would go over the limit for all GPUs together.";
  }
}

export function runRate(run: RunpodRun) {
  return run.pods.reduce((sum, pod) =>
    pod.endedAt === null && pod.id ? sum + pod.rate : sum, 0);
}

export function aboutLeft(left: Range | null) {
  return left ? `about ${Math.round((left.min + left.max) / 2)} min left` : "";
}

function stageOrder(needsDownload: boolean, temporary: boolean): StageId[] {
  if (temporary) {
    return ["waitingGpu", "starting", "downloading", "loading"];
  }
  return needsDownload
    ? ["downloading", "waitingGpu", "starting", "loading"]
    : ["waitingGpu", "starting", "loading"];
}

function stageId(phase: RunpodPhase, first: StageId): StageId | null {
  switch (phase) {
    case "storage": return first;
    case "noStock":
    case "queued": return "waitingGpu";
    case "ready":
    case "stopping":
    case "stopped":
    case "failed": return null;
    default: return phase;
  }
}

// Same decimal MB and rates as ready_minutes in rules.rs. The five fixed
// minutes cover getting the GPU and starting it, before the weights load.
function timings(run: RunpodRun): Record<StageId, Range> {
  const mb = run.quote.modelBytes / 1e6;
  return {
    waitingGpu: { min: 60, max: 60 },
    starting: { min: 240, max: 240 },
    downloading: { min: mb / 400, max: mb / 150 },
    loading: { min: mb / 1000, max: mb / 200 },
  };
}

// The slow end of normal. The hint for starting says 2 to 5 min, so 4 isn't late.
const slowest: Partial<Record<StageId, number>> = { waitingGpu: 120, starting: 300 };

function minutesRange(min: number, max: number): Range {
  return { min: Math.max(1, Math.ceil(min / 60)), max: Math.max(1, Math.ceil(max / 60)) };
}

function describe(run: RunpodRun, phase: RunpodPhase, measured: number | null, download: number | null) {
  switch (phase) {
    case "storage": return ["Making storage", "Runpod is making room for the model."];
    case "downloading": {
      const gb = run.quote.modelBytes / 1e9;
      const size = (value: number) => Number(value.toFixed(gb < 10 ? 1 : 0));
      const amountDone = measured === null ? "" : `${size(gb * measured)} of `;
      const remaining = download === null || download === 0 ? "" : `, about ${Math.max(1, Math.round(download / 60))} min left`;
      return ["Downloading the model", `${amountDone}${size(gb)} GB${remaining}`];
    }
    case "waitingGpu": return ["Waiting for a GPU", "Runpod is looking for a free GPU. Usually about 1 min."];
    case "noStock": return ["Sold out right now", "Try again later or choose another GPU."];
    case "queued": return ["In Runpod's queue", "There is no way to tell when a GPU will be free."];
    case "starting": return ["Getting the machine ready", "Runpod is fetching the software for the machine. Usually 2 to 5 min, and nothing to measure until it is done."];
    case "loading":
      if (run.quote.setup.kind === "image") {
        return ["Starting ComfyUI", ""];
      }
      return run.warming
        ? ["Warming up the model", "The model is in memory and is getting ready to answer."]
        : ["Loading the model", "The machine is loading the model into GPU memory."];
    case "ready": return [run.quote.setup.kind === "image" ? readyMessage(run) : "Ready", ""];
    case "stopping": return ["Turning off", "Waiting for Runpod to confirm the machine is off."];
    case "stopped": return ["Turned off", ""];
    case "failed": return ["It didn't work", run.note ?? ""];
  }
}

export function runProgress(run: RunpodRun, now: number): Progress {
  const { quote } = run;
  const order = stageOrder(quote.needsDownload, !!quote.setup.temporary);

  const phase = run.stopWanted && isOn(run) ? "stopping"
    : run.phase === "loading" && run.progress !== null ? "downloading" : run.phase;
  const current = stageId(phase, order[0]);
  const at = current ? order.indexOf(current) : phase === "ready" ? order.length : -1;
  const times = timings(run);
  const starts = new Map<StageId, number>();
  let downloadStart = run.since;
  let ready = run.readyAt;
  for (const { step, at } of run.steps) {
    const id = stageId(step, order[0]);
    if (id && !starts.has(id) && (step !== "storage" || id === "downloading")) {
      starts.set(id, at);
    }
    if (step === "downloading") {
      downloadStart = at;
    } else if (step === "ready") {
      ready = at;
    }
  }
  if (current && !starts.has(current)) {
    starts.set(current, run.since);
  }
  const reading = phase === "downloading" ? run.progress : phase === "loading" ? run.loaded : null;
  const measured = reading == null ? null : Math.min(1, Math.max(0, reading));
  const percent = measured === null || run.warming ? null : Math.round(measured * 100);
  const stages = order.map((id, index): RunStage => {
    const state = index === at ? "current" : index < at ? "done" : "next";
    const start = starts.get(id);
    const end = state === "current" ? now : index + 1 === order.length ? ready : starts.get(order[index + 1]);
    const tookSeconds = state === "next" || start == null || end == null ? null : Math.max(0, Math.floor(end - start));
    const usualSeconds = Math.max(1, (times[id].min + times[id].max) / 2);
    const estimate = Math.min(0.92, 1 - Math.exp(-(tookSeconds ?? 0) / usualSeconds));
    return {
      id, label: labels[id], state, tookSeconds, usualSeconds,
      measured: state === "current" && measured !== null,
      fraction: state === "done" ? 1 : state === "next" ? 0 : measured ?? estimate,
    };
  });

  const active = stages[at];
  const elapsed = active?.tookSeconds ?? 0;
  const late = !!active && elapsed > (slowest[active.id] ?? times[active.id].max);
  // Storage is part of the displayed stage, but not part of download speed.
  const downloading = now - downloadStart;
  const download = phase === "downloading" && measured !== null && measured >= 0.03 && downloading >= 20
    ? downloading * (1 - measured) / measured : null;
  let left: Range | null = null;
  if (active && phase !== "noStock" && phase !== "queued") {
    const [low, high] = quote.readyMinutes;
    if (at === 0 && download === null && !late) {
      // Keep the card's estimate until we have a speed or a finished stage.
      left = minutesRange(low * 60 - elapsed, high * 60 - elapsed);
    } else {
      const usual = times[active.id];
      const remaining = (seconds: number) => measured === null
        ? Math.max(0, seconds - elapsed) : seconds * (1 - measured);
      let min = download ?? remaining(usual.min);
      let max = download ?? remaining(usual.max);
      for (const id of order.slice(at + 1)) {
        min += times[id].min;
        max += times[id].max;
      }
      if (max > 0) {
        left = minutesRange(min, max);
      }
    }
  }
  const [title, hint] = describe(run, phase, measured, download);
  return {
    stages, left, late, title, percent,
    headline: percent === null ? title : `${title} ${percent}%`,
    hint: late && phase !== "noStock" && phase !== "queued"
      ? "Longer than usual. It turns itself off if it is not ready in time." : hint,
  };
}
