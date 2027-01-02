import { describe, expect, it } from "vitest";
import type { RunpodPhase, RunpodQuote, RunpodRun } from "./runpodApi";
import { runProgress } from "./runpodProgress";

function run(phase: RunpodPhase, changes: Partial<RunpodRun> = {}, temporary = false) {
  const quote = {
    setup: { temporary }, modelBytes: 60e9, needsDownload: true, readyMinutes: [9, 17],
  } as RunpodQuote;
  return {
    phase, quote, steps: [], since: 100, startedAt: 0, readyAt: null, loaded: null,
    progress: null, warming: false, ...changes,
  } as RunpodRun;
}

describe("getting a Runpod model ready", () => {
  it("groups storage with a kept download and times each stage until the next one", () => {
    const result = runProgress(run("starting", {
      steps: [
        { step: "storage", at: 1 }, { step: "downloading", at: 11 }, { step: "waitingGpu", at: 73 },
        { step: "queued", at: 80 }, { step: "starting", at: 103 },
      ],
    }), 123);
    expect(result.stages).toMatchObject([
      { id: "downloading", label: "Downloading", state: "done", tookSeconds: 72, fraction: 1, usualSeconds: 275 },
      { id: "waitingGpu", state: "done", tookSeconds: 30, fraction: 1, usualSeconds: 60 },
      { id: "starting", state: "current", tookSeconds: 20, usualSeconds: 240, measured: false },
      { id: "loading", state: "next", tookSeconds: null, fraction: 0, usualSeconds: 180 },
    ]);
    expect(result.hint).toContain("Usually 2 to 5 min");
    expect(result.left).toEqual({ min: 5, max: 9 });
  });

  it("uses the card at the start and leaves a stored model's download out", () => {
    const start = run("storage");
    expect(runProgress(start, 100)).toMatchObject({
      left: { min: 9, max: 17 }, headline: "Making storage", percent: null,
    });
    const quote = { ...start.quote, needsDownload: false, readyMinutes: [6, 10] as [number, number] };
    const result = runProgress(run("waitingGpu", { quote }), 100);
    expect(result.stages.map((s) => s.id)).toEqual(["waitingGpu", "starting", "loading"]);
    expect(result.left).toEqual({ min: 6, max: 10 });
    expect(result.stages[0].state).toBe("current");
  });

  it("uses the temporary download's own clock even if since was updated", () => {
    const temporary = run("loading", {
      progress: 0.5, since: 295,
      steps: [
        { step: "waitingGpu", at: 1 }, { step: "starting", at: 30 }, { step: "downloading", at: 120 },
      ],
    }, true);
    const result = runProgress(temporary, 300);
    expect(result.headline).toBe("Downloading the model 50%");
    expect(result.stages.map((s) => s.id)).toEqual(["waitingGpu", "starting", "downloading", "loading"]);
    expect(result.stages[2]).toMatchObject({ state: "current", tookSeconds: 180, fraction: 0.5, measured: true });
    expect(result.hint).toBe("30 of 60 GB, about 3 min left");
    expect(result.left).toEqual({ min: 4, max: 8 });
    const loading = runProgress({
      ...temporary, loaded: 0.6, progress: null, steps: [...temporary.steps, { step: "loading", at: 310 }],
    }, 330);
    expect(loading.stages[2].tookSeconds).toBe(190);
    expect(loading.stages[3]).toMatchObject({ state: "current", tookSeconds: 20, fraction: 0.6, measured: true });
    expect(loading.headline).toBe("Loading the model 60%");
    expect(loading.percent).toBe(60);
  });

  it("uses speed only from 3 percent and 20 seconds, excluding storage", () => {
    const download = run("downloading", {
      progress: 0.03, steps: [{ step: "storage", at: 0 }, { step: "downloading", at: 100 }],
    });
    expect(runProgress(download, 119).hint).not.toContain("left");
    expect(runProgress({ ...download, progress: 0.029 }, 120).hint).not.toContain("left");
    expect(runProgress(download, 120)).toMatchObject({
      left: { min: 17, max: 21 }, hint: "2 of 60 GB, about 11 min left", percent: 3,
    });
    expect(runProgress({ ...download, progress: 0 }, 120).stages[0])
      .toMatchObject({ measured: true, fraction: 0 });
  });

  it("marks late estimates and never fills a timed segment or invents a percent", () => {
    const old = run("starting");
    const normal = runProgress(old, 340);
    expect(normal.stages[0].tookSeconds).toBeNull();
    expect(normal.stages[2]).toMatchObject({ measured: false, tookSeconds: 240 });
    expect(normal.stages[2].fraction).toBeGreaterThan(0);
    expect(normal.late).toBe(false);
    const late = runProgress(old, 1900);
    expect(late).toMatchObject({ late: true, percent: null, headline: "Getting the machine ready" });
    expect(late.hint).toContain("Longer than usual");
    expect(late.stages[2].fraction).toBe(0.92);
    expect(runProgress(old, 90).stages[2].fraction).toBe(0);
  });

  it.each([
    ["storage", "Making storage", "downloading"],
    ["downloading", "Downloading the model", "downloading"],
    ["waitingGpu", "Waiting for a GPU", "waitingGpu"],
    ["noStock", "Sold out right now", "waitingGpu"],
    ["queued", "In Runpod's queue", "waitingGpu"],
    ["starting", "Getting the machine ready", "starting"],
    ["loading", "Loading the model", "loading"],
    ["ready", "Ready", undefined],
    ["stopping", "Turning off", undefined],
    ["stopped", "Turned off", undefined],
    ["failed", "It didn't work", undefined],
  ] as const)("handles %s without step history", (phase, headline, id) => {
    const progress = runProgress(run(phase), 115);
    expect(progress.headline).toBe(headline);
    const current = progress.stages.find((stage) => stage.state === "current");
    expect(current?.id).toBe(id);
    if (id) {
      expect(current?.tookSeconds).toBe(15);
    }
    if (!id || phase === "noStock" || phase === "queued") {
      expect(progress.left).toBeNull();
    }
  });

  it("calls out warm-up and stops the last stage clock at ready", () => {
    const loading = run("loading", { loaded: 1, warming: true, steps: [{ step: "loading", at: 190 }] });
    expect(runProgress(loading, 200).headline).toBe("Warming up the model");
    const done = runProgress({
      ...loading, phase: "ready", steps: [...loading.steps, { step: "ready", at: 220 }],
    }, 999);
    expect(done.stages.every((s) => s.state === "done" && s.fraction === 1)).toBe(true);
    expect(done.stages[3].tookSeconds).toBe(30);
    expect(done.left).toBeNull();
  });
});
