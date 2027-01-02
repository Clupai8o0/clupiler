import { describe, expect, it } from "vitest";
import type { RunpodPod, RunpodRun } from "./runpodApi";
import {
  gpuLabel, minutes, money, offText, spentNow, stageText, steps, stopText,
} from "./runpodView";

const pod: RunpodPod = {
  id: "live", name: "one", kind: "gpu", askedAt: 50, endedAt: null, rate: 3.6, stopAt: 3000,
};

function reading(pods: RunpodPod[], spentUsd = 1, id = "r") {
  return { pods, spentUsd, id } as RunpodRun;
}

describe("Runpod cost between readings", () => {
  it("only adds the last hourly rates for live, confirmed pods", () => {
    const run = reading([
      pod,
      { ...pod, id: "two", kind: "download", rate: 0.4 },
      { ...pod, id: "ended", endedAt: 99, rate: 200 },
      { ...pod, id: null, rate: 500 },
    ]);
    expect(spentNow(run, 100, 1000)).toBe(2);
    expect(spentNow(run, 100, 99)).toBe(1);
    expect(spentNow(reading([]), 100, 1000)).toBe(1);
  });

  it("never goes backwards in the same run or adds the elapsed time twice", () => {
    const spentUsd = spentNow(reading([pod]), 100, 110);
    const previous = { id: "r", spentUsd };
    const next = reading([pod], 1.005);
    expect(spentNow(next, 105, 105, previous)).toBe(1.01);
    expect(spentNow(next, 105, 115, previous)).toBeCloseTo(1.015);
    expect(spentNow(reading([], 0, "next"), 105, 115, previous)).toBe(0);
    // A pod that was counted but never came is a real step back.
    expect(spentNow(reading([pod], 0.2), 105, 105, previous)).toBe(0.2);
  });
});

it("uses whole minutes, compact hardware names and dollars with cents", () => {
  expect(minutes(0)).toBe("0 min");
  expect(minutes(42.5)).toBe("42 min");
  expect(minutes(180)).toBe("3 h");
  expect(minutes(90)).toBe("1 h 30 min");
  expect(money(1.2)).toBe("$1.20");
  expect(gpuLabel({ id: "NVIDIA RTX PRO 6000 Blackwell Server Edition", count: 2 })).toBe("2x RTX PRO 6000");
});

it("distinguishes the quiet period from the end of the run", () => {
  const run = { phase: "ready", offAt: 1080, offWhy: "quiet", endBy: 1200, pods: [] as RunpodRun["pods"] } as RunpodRun;
  expect(offText(run, 1)).toBe("Turns off in 18 min if unused");
  expect(offText({ ...run, offWhy: "time" }, 0)).toBe("Turns off in 18 min");
  expect(offText({ ...run, offWhy: "limit" }, 0)).toBe("Turns off in 18 min, at the limit");
  expect(offText({ ...run, offAt: null, offWhy: null }, 1200)).toBe("Turns off in 0 min");
  // The short lease while loading is not the time the user is waiting for.
  expect(offText({ ...run, phase: "loading", offWhy: null }, 0)).toBe("Turns off in at most 20 min");
  // The money may run out before the time does.
  const dear = { ...run, phase: "loading", spentUsd: 1, limitUsd: 2, pods: [{ ...pod, rate: 6 }] } as RunpodRun;
  expect(offText(dear, 0)).toBe("Turns off in at most 10 min");
  expect(offText(dear, 0, 1.5)).toBe("Turns off in at most 5 min");
});

it("orders the stages and skips downloads for a model already on disk", () => {
  expect(stageText("downloading", 0.556)).toBe("Downloading the model 56%");
  expect(steps("queued", true).map(({ label }) => label)).toEqual([
    "Downloading", "Waiting for a GPU", "Starting", "Loading", "Ready",
  ]);
  expect(steps("noStock", true).find((step) => step.current)?.id).toBe("waitingGpu");
  expect(steps("loading", false).filter((step) => step.done).map(({ id }) => id)).toEqual(["waitingGpu", "starting"]);
});

it("shows download progress while a temporary pod loads the model", () => {
  expect(stageText("loading", 0)).toBe("Downloading the model 0%");
  expect(stageText("loading", 0.34)).toBe("Downloading the model 34%");
  expect(stageText("loading", null)).toBe("Loading the model");
  expect(stageText("ready", 1)).toBe("Ready");
});

it("starts a temporary GPU before the download and tracks both parts of loading", () => {
  const downloading = steps("loading", true, { downloading: true });
  expect(downloading.map(({ label }) => label)).toEqual([
    "Waiting for a GPU", "Starting", "Downloading", "Loading", "Ready",
  ]);
  expect(downloading.filter((step) => step.done).map(({ id }) => id)).toEqual(["waitingGpu", "starting"]);
  expect(downloading.find((step) => step.current)?.id).toBe("downloading");
  const loading = steps("loading", false, { downloading: false });
  expect(loading.find((step) => step.current)?.id).toBe("loading");
  expect(loading.find((step) => step.id === "downloading")?.done).toBe(true);
  for (const phase of ["queued", "noStock"] as const) {
    expect(steps(phase, true, { downloading: false })[0]).toMatchObject({ id: "waitingGpu", current: true });
  }
});

it.each([
  ["user", "You turned it off"],
  ["quiet", "Turned off after 20 min without use"],
  ["time", "Time was up"],
  ["limit", "Reached the limit"],
  ["runpod", "Runpod turned it off"],
  ["failed", "It didn't work"],
] as const)("explains the %s stop reason", (stopReason, text) => {
  expect(stopText({ stopReason, quote: { setup: { quietMinutes: 20 } } } as RunpodRun)).toBe(text);
});
