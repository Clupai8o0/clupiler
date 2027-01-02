// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savePowerMode } from "../../power/model/powerMode";
import type { CacheChat } from "../model/promptCache";
import type { Block } from "../model/session";
import { CacheTimer } from "./CacheTimer";

const MIN = 60_000;
const turn: Block = {
  id: "u",
  role: "user",
  text: "Hi",
  startedAt: 0,
  durationMs: 1_000,
  turnMetrics: { cacheReadTokens: 20 },
};
const chat: CacheChat = { harness: "claude", blocks: [turn] };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  savePowerMode("never");
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  savePowerMode("follow");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function render(value = chat)
{
  act(() => root.render(<CacheTimer chat={value} />));
}

function nextTick()
{
  const before = Date.now();
  act(() => void vi.advanceTimersToNextTimer());
  return Date.now() - before;
}

describe("CacheTimer", () => {
  it("ticks by minute, then by second, and stops at zero", () => {
    render();
    expect(container.firstElementChild?.getAttribute("title")).toBe(
      "The provider keeps this chat ready for a while after each turn. After that the next message is re-read at full price.",
    );
    expect(nextTick()).toBe(MIN);
    expect(container.textContent).toBe("cache 4 min");
    act(() => void vi.advanceTimersByTime(3 * MIN));
    expect(nextTick()).toBe(1_000);
    act(() => void vi.advanceTimersByTime(17_000));
    expect(container.textContent).toBe("cache 0:42");
    act(() => void vi.advanceTimersByTime(42_000));
    expect(container.textContent).toBe("cache ended");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks estimates and aligns to the turn when opening a chat mid-minute", () => {
    vi.setSystemTime(1_000 + MIN + 20_000);
    render({ ...chat, harness: "codex" });
    expect(container.textContent).toBe("cache ~4 min");
    expect(nextTick()).toBe(40_000);
    expect(container.textContent).toBe("cache ~3 min");
  });

  it("does not tick while busy or reuse a previous turn's cache", () => {
    render();
    render({ ...chat, busy: true });
    expect(container.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
    render({ ...chat, blocks: [turn, { ...turn, id: "next", turnMetrics: {} }] });
    expect(container.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hides the previous provider's cache after a switch", () => {
    const turnModel = { harness: "claude" as const, id: "sonnet", name: "Sonnet" };
    const blocks = [{ ...turn, turnModel }];
    render({ ...chat, blocks });
    expect(container.textContent).toBe("cache 5 min");
    render({ harness: "codex", blocks });
    expect(container.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the finished turn's long cache even if a draft has timestamps", () => {
    render({
      ...chat,
      blocks: [
        { ...turn, turnMetrics: { cacheWriteTokens: 50, cacheWrite1hTokens: 20 } },
        { ...turn, id: "draft", draft: true },
      ],
    });
    expect(container.textContent).toBe("cache 60 min");
  });

  it("follows the last turn to finish when a Mono retries an earlier bubble", () => {
    vi.setSystemTime(5 * MIN + 1_000);
    render({
      ...chat,
      blocks: [
        { ...turn, id: "retry", sentAt: 0, startedAt: 5 * MIN },
        { ...turn, id: "ran-first" },
      ],
    });
    expect(container.textContent).toBe("cache 5 min");
  });

  it("switches pace mid-countdown without moving the expiry", () => {
    vi.setSystemTime(1_000 + 5 * MIN - 2_500);
    render();
    expect(container.textContent).toBe("cache 0:03");
    act(() => savePowerMode("always"));
    expect(container.textContent).toBe("cache 1 min");
    expect(nextTick()).toBe(2_500);
    expect(container.textContent).toBe("cache ended");
  });

  it("keeps the most recent chat turn when the clock moves back", () => {
    render({
      ...chat,
      blocks: [
        { ...turn, id: "before-clock-change", sentAt: 0, startedAt: MIN, turnMetrics: {} },
        turn,
      ],
      lastTurnBlockId: turn.id,
    });
    expect(container.textContent).toBe("cache 5 min");
  });

  it("does not extend a live countdown when the clock moves back", () => {
    render();
    expect(nextTick()).toBe(MIN);
    vi.setSystemTime(Date.now() - MIN);
    expect(nextTick()).toBe(MIN);
    expect(container.textContent).toBe("cache 3 min");
  });

  it("starts the clock when the turn finishes even if time moved back while busy", () => {
    vi.setSystemTime(MIN + 1_000);
    render({ ...chat, busy: true });
    vi.setSystemTime(1_000);
    // The reducer clamps a negative duration to zero, keeping the original start.
    render({ ...chat, blocks: [{ ...turn, startedAt: MIN + 1_000, durationMs: 0 }] });
    expect(container.textContent).toBe("cache 5 min");
    expect(nextTick()).toBe(MIN);
    expect(container.textContent).toBe("cache 4 min");
  });

  it("keeps elapsed time when the wall clock jumps forward and back", () => {
    render();
    vi.setSystemTime(Date.now() + 2 * MIN);
    nextTick();
    expect(container.textContent).toBe("cache 2 min");
    vi.setSystemTime(Date.now() - 2 * MIN);
    nextTick();
    expect(container.textContent).toBe("cache 1:00");
  });

  it("updates once a minute even in the last minute while saving power", () => {
    render();
    act(() => savePowerMode("always"));
    expect(nextTick()).toBe(MIN);
    expect(container.textContent).toBe("cache 4 min");
    act(() => void vi.advanceTimersByTime(3 * MIN));
    expect(container.textContent).toBe("cache 1 min");
    expect(nextTick()).toBe(MIN);
    expect(container.textContent).toBe("cache ended");
  });
});
