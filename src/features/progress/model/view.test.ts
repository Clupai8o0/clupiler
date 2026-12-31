import { describe, expect, it } from "vitest";
import type { SessionProgress } from "./types";
import { clockTime, progressView, progressVisible, roughTime } from "./view";

const MIN = 60_000;
const NOW = 1_000 * MIN;

function progress(over: Partial<SessionProgress> = {}): SessionProgress
{
  return {
    goals: [
      { text: "Read", estMs: 5 * MIN, spentMs: 4 * MIN, blockId: "a" },
      { text: "Build", estMs: 10 * MIN, spentMs: MIN, blockId: "b" },
      { text: "Check", estMs: 5 * MIN, spentMs: 0 },
    ],
    current: 1,
    since: NOW - 2 * MIN,
    ...over,
  };
}

describe("progressView", () => {
  it("counts real time for done goals and estimates for the rest", () => {
    const view = progressView(progress(), NOW);
    expect(view.spentMs).toBe(7 * MIN);
    expect(view.totalMs).toBe(19 * MIN);
    expect(view.plannedMs).toBe(20 * MIN);
    expect(view).toMatchObject({ late: false, finished: false });
    expect(view.goals.map((goal) => goal.state)).toEqual(["done", "current", "next"]);
    expect(view.goals.map((goal) => goal.filled)).toEqual([1, 0.3, 0]);
    expect(view.goals[2].startsInMs).toBe(7 * MIN);
  });

  it("stands still while paused", () => {
    const paused = progress({ since: undefined });
    expect(progressView(paused, NOW + 60 * MIN)).toEqual(progressView(paused, NOW));
    expect(progressView(paused, NOW).spentMs).toBe(5 * MIN);
  });

  it("keeps a late goal short of full and marks where its estimate ended", () => {
    const view = progressView(progress({ since: NOW - 19 * MIN }), NOW);
    expect(view.late).toBe(true);
    const goal = view.goals[1];
    expect(goal.spentMs).toBe(20 * MIN);
    expect(goal.filled).toBeLessThan(1);
    expect(goal.estimate).toBeCloseTo(goal.filled / 2);
    expect(view.totalMs).toBeGreaterThan(view.spentMs + 5 * MIN);
  });

  it("is not late for a done goal that ran over", () => {
    const over = progress();
    over.goals[0].spentMs = 9 * MIN;
    expect(progressView(over, NOW).late).toBe(false);
  });

  it("finishes with the time it took", () => {
    const done = progress({ current: 3, since: undefined, endedAt: NOW });
    const view = progressView(done, NOW + MIN);
    expect(view).toMatchObject({ finished: true, late: false, spentMs: 5 * MIN, totalMs: 5 * MIN });
    expect(view.goals.every((goal) => goal.filled === 1)).toBe(true);
  });

  it("survives a clock set back", () => {
    expect(progressView(progress({ since: NOW + MIN }), NOW).spentMs).toBe(5 * MIN);
  });
});

describe("progressVisible", () => {
  const done = progress({ current: 3, since: undefined, endedAt: NOW });
  const user = (startedAt?: number, sentAt?: number) => ({ role: "user" as const, startedAt, sentAt });

  it("hides nothing to show", () => {
    expect(progressVisible(undefined, [])).toBe(false);
    expect(progressVisible({ goals: [], current: 0 }, [])).toBe(false);
  });

  it("keeps an unfinished bar whatever was written", () => {
    expect(progressVisible(progress(), [user(NOW + MIN)])).toBe(true);
  });

  it("stays when only the app wrote after the end", () => {
    expect(progressVisible(done, [{ ...user(NOW + MIN), internal: true }])).toBe(true);
    expect(progressVisible(done, [user(NOW + MIN)])).toBe(false);
  });

  it("drops a finished bar once the user writes again", () => {
    expect(progressVisible(done, [user(NOW - MIN), { role: "assistant" }])).toBe(true);
    expect(progressVisible(done, [user(NOW - MIN), user(NOW + 1)])).toBe(false);
    expect(progressVisible(done, [user(NOW - MIN), user(undefined, NOW + 1)])).toBe(false);
  });
});

describe("times", () => {
  it("reads like a video's clock", () => {
    expect(clockTime(0)).toBe("0:00");
    expect(clockTime(304_900)).toBe("5:04");
    expect(clockTime(3_729_000)).toBe("1:02:09");
  });

  it("rounds durations to minutes", () => {
    expect(roughTime(5_000)).toBe("1 min");
    expect(roughTime(59.6 * MIN)).toBe("1 h");
    expect(roughTime(75 * MIN)).toBe("1 h 15 min");
  });
});
