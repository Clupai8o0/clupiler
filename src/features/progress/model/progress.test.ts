import { describe, expect, it } from "vitest";
import {
  applyProgressOp,
  goalSpentMs,
  progressAfterCut,
  progressOpProblem,
  restoreProgress,
  runProgressClock,
  sanitizeProgressOp,
  savedProgress,
} from "./progress";
import type { ProgressOp, SessionProgress } from "./types";

function setOp(goals: { text: string; minutes: number; steps?: string[] }[]): ProgressOp
{
  return sanitizeProgressOp({ action: "set", goals });
}

function started(count = 3, now = 1_000): SessionProgress
{
  const goals = Array.from({ length: count }, (_, index) => ({
    text: `Goal ${index + 1}`,
    minutes: 6,
  }));
  return applyProgressOp(undefined, setOp(goals), now, {
    running: true,
    blockId: "b1",
  })!;
}

describe("sanitizeProgressOp", () => {
  it("turns minutes into ms, trims and cuts text and steps", () => {
    const op = sanitizeProgressOp({
      action: "set",
      goals: [
        {
          text: `  ${"a".repeat(119)}🚀  `,
          minutes: 6,
          steps: ["  One  ", "   ", `${"s".repeat(159)}🚀`, "Two"],
        },
        { text: "  Second  ", minutes: 0.1 },
      ],
    });
    expect(op).toEqual({
      action: "set",
      goals: [
        {
          text: "a".repeat(119),
          estMs: 360_000,
          steps: ["One", "s".repeat(159), "Two"],
        },
        { text: "Second", estMs: 30_000 },
      ],
    });
    const big = sanitizeProgressOp({
      action: "update",
      goals: [
        { text: "x".repeat(130), minutes: 9999, steps: ["a", " ", "b", "c", "d", "e", "f", "g", "h", "i"] },
      ],
    });
    expect(big.goals).toEqual([
      {
        text: "x".repeat(120),
        estMs: 600 * 60_000,
        steps: ["a", "b", "c", "d", "e", "f", "g", "h"],
      },
    ]);
  });

  it("clamps minutes to the lowest allowed value and rejects missing or non-finite ones", () => {
    const low = sanitizeProgressOp({
      action: "update",
      goals: [{ text: "One", minutes: -5 }],
    });
    expect(low.goals?.[0].estMs).toBe(30_000);
    for (const minutes of [undefined, "6", NaN, Infinity, null]) {
      expect(() =>
        sanitizeProgressOp({ action: "update", goals: [{ text: "One", minutes }] }),
      ).toThrow(/minutes/);
    }
  });

  it("checks goal counts for set and update", () => {
    expect(() => sanitizeProgressOp({ action: "set", goals: [{ text: "One", minutes: 1 }] })).toThrow(/2 to 12/);
    expect(() =>
      sanitizeProgressOp({
        action: "set",
        goals: Array.from({ length: 13 }, (_, i) => ({ text: `G${i}`, minutes: 1 })),
      }),
    ).toThrow(/2 to 12/);
    expect(() => sanitizeProgressOp({ action: "update", goals: [] })).toThrow(/1 to 12/);
    expect(() =>
      sanitizeProgressOp({
        action: "update",
        goals: Array.from({ length: 13 }, (_, i) => ({ text: `G${i}`, minutes: 1 })),
      }),
    ).toThrow(/1 to 12/);
  });

  it("rejects bad shapes and text", () => {
    for (const value of [null, [], "set", 3, {}]) {
      expect(() => sanitizeProgressOp(value)).toThrow(/action|object/);
    }
    expect(() => sanitizeProgressOp({ action: "explode" })).toThrow(/action/);
    expect(() => sanitizeProgressOp({ action: "set", goals: "no" })).toThrow(/goals/);
    expect(() => sanitizeProgressOp({ action: "set", goals: [null, { text: "x", minutes: 1 }] })).toThrow(/goal 1/);
    expect(() => sanitizeProgressOp({ action: "set", goals: [{ text: "   ", minutes: 1 }, { text: "b", minutes: 1 }] })).toThrow(/text/);
    expect(() =>
      sanitizeProgressOp({ action: "set", goals: [{ text: "a", minutes: 1, steps: "x" }, { text: "b", minutes: 1 }] }),
    ).toThrow(/steps/);
    expect(() =>
      sanitizeProgressOp({ action: "set", goals: [{ text: "a", minutes: 1, steps: [3] }, { text: "b", minutes: 1 }] }),
    ).toThrow(/step/);
  });

  it("accepts next with a whole to and clear, and rejects bad to", () => {
    expect(sanitizeProgressOp({ action: "next" })).toEqual({ action: "next" });
    expect(sanitizeProgressOp({ action: "next", to: 3 })).toEqual({ action: "next", to: 3 });
    for (const to of [1.5, "3", NaN, Infinity, null]) {
      expect(() => sanitizeProgressOp({ action: "next", to })).toThrow(/to/);
    }
    expect(sanitizeProgressOp({ action: "clear", goals: [], to: 2 })).toEqual({ action: "clear" });
  });
});

describe("applyProgressOp set and clear", () => {
  it("starts a new list on goal one, running only when asked", () => {
    const running = applyProgressOp(
      undefined,
      setOp([{ text: "One", minutes: 6, steps: ["a"] }, { text: "Two", minutes: 2 }]),
      1_000,
      { running: true, blockId: "b1" },
    );
    expect(running).toEqual({
      goals: [
        { text: "One", estMs: 360_000, steps: ["a"], spentMs: 0, blockId: "b1" },
        { text: "Two", estMs: 120_000, spentMs: 0 },
      ],
      current: 0,
      since: 1_000,
    });
    const paused = applyProgressOp(
      running,
      setOp([{ text: "A", minutes: 1 }, { text: "B", minutes: 1 }]),
      2_000,
      { running: false, blockId: "b2" },
    );
    expect(paused).toEqual({
      goals: [
        { text: "A", estMs: 60_000, spentMs: 0, blockId: "b2" },
        { text: "B", estMs: 60_000, spentMs: 0 },
      ],
      current: 0,
    });
    expect(paused).not.toHaveProperty("since");
  });

  it("clears to undefined and leaves a bad set unchanged", () => {
    const progress = started();
    expect(applyProgressOp(progress, { action: "clear" }, 2_000, { running: true })).toBeUndefined();
    expect(applyProgressOp(progress, { action: "set", goals: [] }, 2_000, { running: true })).toBe(progress);
  });
});

describe("applyProgressOp next", () => {
  it("folds elapsed time, starts the next goal and gives it the block", () => {
    const next = applyProgressOp(started(), { action: "next" }, 61_000, {
      running: true,
      blockId: "b2",
    });
    expect(next?.current).toBe(1);
    expect(next?.since).toBe(61_000);
    expect(next?.goals[0].spentMs).toBe(60_000);
    expect(next?.goals[1].blockId).toBe("b2");
    expect(next?.goals[2].spentMs).toBe(0);
  });

  it("jumps forward, leaving skipped goals at zero spent", () => {
    const next = applyProgressOp(started(), { action: "next", to: 3 }, 21_000, {
      running: true,
      blockId: "b3",
    });
    expect(next?.current).toBe(2);
    expect(next?.goals.map((goal) => goal.spentMs)).toEqual([20_000, 0, 0]);
    expect(next?.goals[2].blockId).toBe("b3");
    expect(next?.goals[1].blockId).toBeUndefined();
  });

  it("finishes at one past the last goal by folding time and setting endedAt", () => {
    const before = applyProgressOp(started(2), { action: "next" }, 11_000, {
      running: true,
      blockId: "b2",
    })!;
    const done = applyProgressOp(before, { action: "next" }, 16_000, {
      running: true,
      blockId: "b3",
    })!;
    expect(done.current).toBe(2);
    expect(done.endedAt).toBe(16_000);
    expect(done).not.toHaveProperty("since");
    expect(done.goals.map((goal) => goal.spentMs)).toEqual([10_000, 5_000]);
  });

  it("refuses to go back or past the end, and ignores finished or missing lists", () => {
    const progress = applyProgressOp(started(3), { action: "next" }, 5_000, {
      running: true,
      blockId: "b2",
    })!;
    expect(
      applyProgressOp(progress, { action: "next", to: 1 }, 6_000, { running: true, blockId: "b" }),
    ).toBe(progress);
    expect(
      applyProgressOp(progress, { action: "next", to: 5 }, 6_000, { running: true, blockId: "b" }),
    ).toBe(progress);
    expect(
      applyProgressOp(undefined, { action: "next" }, 6_000, { running: true, blockId: "b" }),
    ).toBeUndefined();
    const done = applyProgressOp(started(2), { action: "next", to: 3 }, 11_000, {
      running: true,
      blockId: "b2",
    })!;
    expect(applyProgressOp(done, { action: "next" }, 12_000, { running: true })).toBe(done);
  });

  it("does not restart the clock when not running, and counts negative elapsed as zero", () => {
    const before = applyProgressOp(started(2), { action: "next" }, 500, {
      running: false,
      blockId: "b2",
    })!;
    expect(before).not.toHaveProperty("since");
    expect(before.goals[0].spentMs).toBe(0);
    expect(before.current).toBe(1);

    const negative = applyProgressOp(started(), { action: "next" }, 500, {
      running: true,
      blockId: "b2",
    })!;
    expect(negative.goals[0].spentMs).toBe(0);
    expect(negative.since).toBe(500);
  });
});

describe("applyProgressOp update", () => {
  it("keeps finished goals and replaces the unfinished ones, carrying the current fields", () => {
    const before = applyProgressOp(started(3), { action: "next", to: 2 }, 5_000, {
      running: true,
      blockId: "b2",
    })!;
    const updated = applyProgressOp(
      before,
      {
        action: "update",
        goals: [
          { text: "New current", estMs: 120_000, steps: ["do"] },
          { text: "New next", estMs: 60_000 },
        ],
      },
      8_000,
      { running: true, blockId: "ignored" },
    )!;
    expect(updated.current).toBe(1);
    expect(updated.since).toBe(5_000);
    expect(updated.goals).toEqual([
      { text: "Goal 1", estMs: 360_000, spentMs: 4_000, blockId: "b1" },
      {
        text: "New current",
        estMs: 120_000,
        steps: ["do"],
        spentMs: 0,
        blockId: "b2",
      },
      { text: "New next", estMs: 60_000, spentMs: 0 },
    ]);
  });

  it("keeps the current goal's spent time while paused", () => {
    const before = applyProgressOp(started(2), { action: "next" }, 5_000, {
      running: true,
      blockId: "b2",
    })!;
    const paused = runProgressClock(before, false, 8_000)!;
    const updated = applyProgressOp(
      paused,
      { action: "update", goals: [{ text: "Only", estMs: 60_000 }] },
      9_000,
      { running: true, blockId: "b9" },
    )!;
    expect(updated.goals[1]).toEqual({
      text: "Only",
      estMs: 60_000,
      spentMs: 3_000,
      blockId: "b2",
    });
    expect(updated).not.toHaveProperty("since");
  });

  it("continues a finished list with new goals and removes endedAt", () => {
    const done = applyProgressOp(started(2), { action: "next", to: 3 }, 11_000, {
      running: true,
      blockId: "b2",
    })!;
    const updated = applyProgressOp(
      done,
      { action: "update", goals: [{ text: "More", estMs: 180_000 }] },
      20_000,
      { running: true, blockId: "b3" },
    )!;
    expect(updated.current).toBe(2);
    expect(updated).not.toHaveProperty("endedAt");
    expect(updated.since).toBe(20_000);
    expect(updated.goals[2]).toEqual({
      text: "More",
      estMs: 180_000,
      spentMs: 0,
      blockId: "b3",
    });
  });

  it("leaves a missing list or empty update unchanged", () => {
    expect(applyProgressOp(undefined, { action: "update", goals: [{ text: "A", estMs: 60_000 }] }, 1, { running: true })).toBeUndefined();
    const progress = started();
    expect(applyProgressOp(progress, { action: "update", goals: [] }, 2, { running: true })).toBe(progress);
  });
});

describe("progressOpProblem", () => {
  it("asks for set first when there are no goals", () => {
    expect(progressOpProblem(undefined, { action: "set", goals: [] })).toBeUndefined();
    expect(progressOpProblem(undefined, { action: "clear" })).toBeUndefined();
    expect(progressOpProblem(undefined, { action: "next" })).toMatch(/set/);
    expect(progressOpProblem(undefined, { action: "update", goals: [{ text: "A", estMs: 1 }] })).toMatch(/set/);
  });

  it("rejects next to a goal that went back or past the end", () => {
    const progress = applyProgressOp(started(3), { action: "next" }, 5_000, {
      running: true,
      blockId: "b2",
    })!;
    expect(progressOpProblem(progress, { action: "next" })).toBeUndefined();
    expect(progressOpProblem(progress, { action: "next", to: 2 })).toBeUndefined();
    expect(progressOpProblem(progress, { action: "next", to: 4 })).toBeUndefined();
    expect(progressOpProblem(progress, { action: "next", to: 1 })).toMatch(/to/);
    expect(progressOpProblem(progress, { action: "next", to: 5 })).toMatch(/to/);
    expect(progressOpProblem(progress, { action: "next", to: 2.5 })).toMatch(/to/);
  });

  it("allows update on unfinished and finished lists, and rejects next when finished", () => {
    const progress = started(2);
    expect(progressOpProblem(progress, { action: "update", goals: [{ text: "A", estMs: 1 }] })).toBeUndefined();
    const done = applyProgressOp(progress, { action: "next", to: 3 }, 5_000, {
      running: true,
      blockId: "b2",
    })!;
    expect(progressOpProblem(done, { action: "update", goals: [{ text: "A", estMs: 1 }] })).toBeUndefined();
    expect(progressOpProblem(done, { action: "next" })).toMatch(/finished/i);
  });
});

describe("runProgressClock", () => {
  it("starts once and returns the same object while already running", () => {
    const progress: SessionProgress = {
      goals: [{ text: "One", estMs: 60_000, spentMs: 0 }],
      current: 0,
    };
    const running = runProgressClock(progress, true, 1_000)!;
    expect(running).not.toBe(progress);
    expect(running.since).toBe(1_000);
    expect(runProgressClock(running, true, 2_000)).toBe(running);
  });

  it("pauses by folding time and returns the same object when already paused", () => {
    const running = runProgressClock(
      { goals: [{ text: "One", estMs: 60_000, spentMs: 500 }], current: 0 },
      true,
      1_000,
    )!;
    expect(runProgressClock(running, false, 3_500)).toEqual({
      goals: [{ text: "One", estMs: 60_000, spentMs: 3_000 }],
      current: 0,
    });
    const paused = runProgressClock(running, false, 3_500)!;
    expect(runProgressClock(paused, false, 9_000)).toBe(paused);
  });

  it("counts negative elapsed as zero", () => {
    const running = runProgressClock(
      { goals: [{ text: "One", estMs: 60_000, spentMs: 100 }], current: 0 },
      true,
      5_000,
    )!;
    const paused = runProgressClock(running, false, 1_000)!;
    expect(paused.goals[0].spentMs).toBe(100);
    expect(paused).not.toHaveProperty("since");
  });

  it("pauses and resumes adding up without counting time twice", () => {
    let progress: SessionProgress | undefined = {
      goals: [
        { text: "One", estMs: 60_000, spentMs: 0 },
        { text: "Two", estMs: 60_000, spentMs: 0 },
      ],
      current: 0,
    };
    progress = runProgressClock(progress, true, 1_000);
    progress = runProgressClock(progress, false, 11_000);
    expect(progress?.goals[0].spentMs).toBe(10_000);
    progress = runProgressClock(progress, true, 20_000);
    progress = runProgressClock(progress, false, 35_000);
    expect(progress?.goals[0].spentMs).toBe(25_000);
    expect(progress).not.toHaveProperty("since");
  });

  it("never starts on a finished list and leaves empty or missing progress alone", () => {
    const done: SessionProgress = {
      goals: [{ text: "One", estMs: 60_000, spentMs: 10 }],
      current: 1,
      endedAt: 500,
    };
    expect(runProgressClock(done, true, 1_000)).toBe(done);
    expect(runProgressClock(undefined, true, 1_000)).toBeUndefined();
    const empty: SessionProgress = { goals: [], current: 0 };
    expect(runProgressClock(empty, true, 1_000)).toBe(empty);
  });
});

describe("goalSpentMs", () => {
  it("adds running time only to the current goal", () => {
    const progress: SessionProgress = {
      goals: [
        { text: "One", estMs: 60_000, spentMs: 100 },
        { text: "Two", estMs: 60_000, spentMs: 200 },
      ],
      current: 0,
      since: 1_000,
    };
    expect(goalSpentMs(progress, 0, 1_500)).toBe(600);
    expect(goalSpentMs(progress, 1, 1_500)).toBe(200);
    expect(goalSpentMs(progress, 0, 500)).toBe(100);
    expect(goalSpentMs(progress, 5, 1_500)).toBe(0);
    expect(goalSpentMs(undefined, 0, 1_500)).toBe(0);
  });
});

describe("savedProgress and restoreProgress", () => {
  it("folds running time into the current goal and drops since", () => {
    const progress: SessionProgress = {
      goals: [
        { text: "One", estMs: 60_000, spentMs: 100, blockId: "b1" },
        { text: "Two", estMs: 60_000, spentMs: 0 },
      ],
      current: 0,
      since: 1_000,
    };
    const saved = savedProgress(progress, 4_000)!;
    expect(saved).toEqual({
      goals: [
        { text: "One", estMs: 60_000, spentMs: 3_100, blockId: "b1" },
        { text: "Two", estMs: 60_000, spentMs: 0 },
      ],
      current: 0,
    });
    expect(saved).not.toHaveProperty("since");
    expect(progress.since).toBe(1_000);
    expect(progress.goals[0].spentMs).toBe(100);
    expect(savedProgress(undefined, 4_000)).toBeUndefined();
  });

  it("does not fold negative time, and keeps a finished copy clean", () => {
    const progress: SessionProgress = {
      goals: [{ text: "One", estMs: 60_000, spentMs: 50 }],
      current: 1,
      endedAt: 300,
      since: 500,
    };
    expect(savedProgress(progress, 400)).toEqual({
      goals: [{ text: "One", estMs: 60_000, spentMs: 50 }],
      current: 1,
      endedAt: 300,
    });
  });

  it("restores a copy field by field, cuts, clamps and drops since", () => {
    const restored = restoreProgress({
      goals: [
        {
          text: ` ${"a".repeat(130)} `,
          estMs: 1,
          spentMs: -5,
          steps: ["  step  ", " ", "x".repeat(200), 5],
          blockId: "b1",
        },
        { text: "Two", estMs: 9_999_999_999, spentMs: 20, steps: "bad" },
        { text: "", estMs: 60_000 },
        { text: "Bad est", estMs: "soon" },
        "nope",
      ],
      current: 1,
      since: 123,
      endedAt: 456,
    });
    expect(restored).toEqual({
      goals: [
        {
          text: "a".repeat(120),
          estMs: 30_000,
          steps: ["step", "x".repeat(160)],
          spentMs: 0,
          blockId: "b1",
        },
        { text: "Two", estMs: 600 * 60_000, spentMs: 20 },
      ],
      current: 1,
      endedAt: 456,
    });
    expect(restored).not.toHaveProperty("since");
  });

  it("throws away saved copies it cannot read", () => {
    expect(restoreProgress(undefined)).toBeUndefined();
    expect(restoreProgress(null)).toBeUndefined();
    expect(restoreProgress([])).toBeUndefined();
    expect(restoreProgress({ goals: "no", current: 0 })).toBeUndefined();
    expect(restoreProgress({ goals: [], current: 0 })).toBeUndefined();
    expect(restoreProgress({ goals: [{ text: "A", estMs: 60_000 }], current: 2 })).toBeUndefined();
    expect(restoreProgress({ goals: [{ text: "A", estMs: 60_000 }], current: 0.5 })).toBeUndefined();
    expect(restoreProgress({ goals: [{ text: "A", estMs: 60_000 }], current: 0, since: 10 })).toEqual({
      goals: [{ text: "A", estMs: 60_000, spentMs: 0 }],
      current: 0,
    });
  });
});

describe("one bar's size", () => {
  const goals = (count: number) => Array.from({ length: count }, () => ({ text: "A", estMs: 60_000 }));

  it("asks for a new list once finished goals fill the bar", () => {
    const full = { goals: goals(20).map((goal) => ({ ...goal, spentMs: 0 })), current: 20, endedAt: 1 };
    expect(progressOpProblem(full, { action: "update", goals: goals(4) })).toBeUndefined();
    expect(progressOpProblem(full, { action: "update", goals: goals(5) })).toMatch(/"action":"set"/);
    const { endedAt: _endedAt, ...half } = { ...full, current: 13 };
    expect(progressOpProblem(half, { action: "update", goals: goals(11) })).toBeUndefined();
    expect(progressOpProblem(half, { action: "update", goals: goals(12) })).toMatch(/13 are finished/);
  });
});

describe("progressAfterCut", () => {
  const progress = {
    goals: [
      { text: "A", estMs: 1, spentMs: 5, blockId: "a" },
      { text: "B", estMs: 1, spentMs: 0, blockId: "b" },
      { text: "C", estMs: 1, spentMs: 0 },
    ],
    current: 1,
  };

  it("leaves goals alone when their messages are still there", () => {
    expect(progressAfterCut(progress, [{ id: "a" }, { id: "b" }])).toBe(progress);
    expect(progressAfterCut(undefined, [])).toBeUndefined();
  });

  it("drops jumps into the cut part, and a list made there", () => {
    const cut = progressAfterCut(progress, [{ id: "a" }])!;
    expect(cut.goals.map((goal) => goal.blockId)).toEqual(["a", undefined, undefined]);
    expect(cut.current).toBe(1);
    expect(progressAfterCut(progress, [{ id: "b" }])).toBeUndefined();
  });
});
