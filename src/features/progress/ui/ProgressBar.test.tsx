// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionProgress } from "../model/types";
import { timeOfDay } from "../model/view";
import { ProgressBar } from "./ProgressBar";

const MIN = 60_000;
const NOW = new Date("2026-12-31T14:00:00").getTime();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function progress(over: Partial<SessionProgress> = {}): SessionProgress
{
  return {
    goals: [
      { text: "Read the code", estMs: 5 * MIN, spentMs: 4 * MIN, blockId: "a", steps: ["Find it"] },
      { text: "Build it", estMs: 10 * MIN, spentMs: 0, blockId: "b" },
      { text: "Check it", estMs: 5 * MIN, spentMs: 0 },
    ],
    current: 1,
    since: NOW - 2 * MIN,
    ...over,
  };
}

type Extra = Omit<Parameters<typeof ProgressBar>[0], "progress">;

function render(value: SessionProgress, extra: Extra = {})
{
  act(() => root.render(<ProgressBar progress={value} {...extra} />));
}

const text = (selector: string) => document.querySelector(selector)?.textContent;
const goal = (number: number) =>
  container.querySelector<HTMLButtonElement>(`[data-goal="${number}"]`)!;

function hover(target: Element)
{
  act(() => {
    target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  });
}

describe("ProgressBar", () => {
  it("shows a piece per goal, the working time and the finish time", () => {
    render(progress());
    expect(container.querySelectorAll("[data-goal]")).toHaveLength(3);
    expect(text("[data-progress-now]")).toBe("6:00");
    expect(text("[data-progress-title]")).toBe("Build it");
    expect(text("[data-progress-finish]")).toBe(`Done about ${timeOfDay(NOW + 13 * MIN)}`);
    expect(goal(2).getAttribute("aria-label")).toContain("Goal 2 of 3: Build it. 2 min so far, planned 10 min");
  });

  it("ticks while the clock runs and stands still when paused", () => {
    render(progress());
    act(() => void vi.advanceTimersByTime(3_000));
    expect(text("[data-progress-now]")).toBe("6:03");
    render(progress({ since: undefined }));
    act(() => void vi.advanceTimersByTime(5_000));
    expect(text("[data-progress-now]")).toBe("4:00");
    expect(text("[data-progress-title]")).toBe("Paused: Build it");
    expect(text("[data-progress-finish]")).toBe("15 min left");
  });

  it("says when it waits for an answer", () => {
    render(progress({ since: undefined }), { needsInput: true });
    expect(text("[data-progress-title]")).toBe("Waiting for your answer");
    expect(text("[data-progress-finish]")).toBe("15 min left after that");
  });

  it("says how late a goal is", () => {
    render(progress({ since: NOW - 15 * MIN }));
    expect(text("[data-progress-finish]")).toMatch(/, 5 min late$/);
    expect(container.querySelector("[data-progress-now]")!.className).toContain("amber");
  });

  it("sums up when every goal is done", () => {
    render(progress({ current: 3, since: undefined, endedAt: NOW }));
    expect(text("[data-progress-now]")).toBe("Done in 4 min");
    expect(text("[data-progress-title]")).toBe("All 3 goals");
    expect(text("[data-progress-finish]")).toBe("Planned 20 min");
    expect(goal(3).getAttribute("aria-label")).toContain("Skipped, planned 5 min");
  });

  it("opens a card on hover and closes it when the pointer leaves", () => {
    render(progress(), { onJump: vi.fn() });
    hover(goal(1));
    const card = text("[data-goal-card]");
    expect(card).toContain("1. Read the code");
    expect(card).toContain("Took 4 min, planned 5 min");
    expect(card).toContain("Find it");
    expect(card).toContain("Click to jump");
    hover(goal(3));
    expect(text("[data-goal-card]")).not.toContain("Click to jump");
    act(() => {
      goal(3).dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }),
      );
    });
    expect(document.querySelector("[data-goal-card]")).toBeNull();
  });

  it("jumps to where a started goal began, and not for one to come", () => {
    const onJump = vi.fn();
    render(progress(), { onJump });
    act(() => goal(1).click());
    act(() => goal(3).click());
    expect(onJump.mock.calls).toEqual([["a"]]);
  });

  it("can be put away only while nothing runs", () => {
    const onDismiss = vi.fn();
    const hide = () => container.querySelector<HTMLButtonElement>('[aria-label="Hide progress"]');
    render(progress(), { onDismiss });
    expect(hide()).toBeNull();
    render(progress({ since: undefined }), { onDismiss, needsInput: true });
    expect(hide()).toBeNull();
    render(progress({ since: undefined }), { onDismiss });
    act(() => hide()!.click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("lists every goal and jumps from the list", () => {
    const onJump = vi.fn();
    render(progress(), { onJump });
    act(() => container.querySelector<HTMLButtonElement>("[aria-expanded]")!.click());
    const rows = document.querySelectorAll<HTMLButtonElement>("[data-goal-row]");
    expect([...rows].map((row) => row.textContent)).toEqual([
      "Read the code4 min",
      "Build it2:00 of 10 min",
      "Check it5 min",
    ]);
    act(() => rows[1].click());
    expect(onJump).toHaveBeenCalledWith("b");
    expect(document.querySelector("[data-goal-row]")).toBeNull();
  });
});
