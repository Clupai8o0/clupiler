import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START_GATE_HOLD_MS, START_GATE_LIMIT, StartCancelled, createStartGate } from "./startGate";

/** A start the test finishes by hand. */
function held() {
  let finish!: () => void;
  let fail!: (error: unknown) => void;
  const began = vi.fn();
  const start = () =>
    new Promise<string>((resolve, reject) => {
      began();
      finish = () => resolve("pid");
      fail = reject;
    });
  return { start, began, finish: () => finish(), fail: (error: unknown) => fail(error) };
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the start gate", () => {
  it("lets three agents start at once by default and holds a place for a moment after each start", () => {
    expect(START_GATE_LIMIT).toBe(3);
    expect(START_GATE_HOLD_MS).toBeGreaterThanOrEqual(500);
  });

  it("starts up to the limit at once and makes the rest wait in the order they asked", async () => {
    const gate = createStartGate(2);
    const starts = ["a", "b", "c", "d"].map(() => held());
    const results = starts.map((one, index) => gate.run("abcd"[index], one.start));
    await settle();
    expect(starts.map((one) => one.began.mock.calls.length)).toEqual([1, 1, 0, 0]);
    expect(gate.waiting()).toEqual(["c", "d"]);
    expect(gate.active()).toBe(2);
    starts[0].finish();
    expect(await results[0]).toBe("pid");
    // The place is kept while the new agent is still loading.
    await settle();
    expect(starts[2].began).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
    expect(starts[2].began).toHaveBeenCalledTimes(1);
    expect(starts[3].began).not.toHaveBeenCalled();
    expect(gate.waiting()).toEqual(["d"]);
  });

  it("frees a place at once when the agent says it is ready", async () => {
    const gate = createStartGate(1);
    const first = held();
    const second = held();
    void gate.run("a", first.start);
    void gate.run("b", second.start);
    await settle();
    first.finish();
    await settle();
    expect(second.began).not.toHaveBeenCalled();
    gate.ready("a");
    await settle();
    expect(second.began).toHaveBeenCalledTimes(1);
    // Saying it again, or for a chat that holds no place, changes nothing.
    gate.ready("a");
    gate.ready("nobody");
    expect(gate.active()).toBe(1);
  });

  it("frees a place at once when a start fails, and passes the failure on", async () => {
    const gate = createStartGate(1);
    const first = held();
    const second = held();
    const failed = gate.run("a", first.start);
    void gate.run("b", second.start);
    await settle();
    first.fail(new Error("no such agent"));
    await expect(failed).rejects.toThrow("no such agent");
    await settle();
    expect(second.began).toHaveBeenCalledTimes(1);
  });

  it("moves the chat being looked at to the front of the line", async () => {
    const gate = createStartGate(1);
    const starts = ["a", "b", "c", "d"].map(() => held());
    starts.forEach((one, index) => void gate.run("abcd"[index], one.start));
    await settle();
    gate.prioritize("d");
    expect(gate.waiting()).toEqual(["d", "b", "c"]);
    // One that already started, or is not waiting, is left alone.
    gate.prioritize("a");
    gate.prioritize("nobody");
    expect(gate.waiting()).toEqual(["d", "b", "c"]);
    starts[0].finish();
    gate.ready("a");
    await settle();
    expect(starts[3].began).toHaveBeenCalledTimes(1);
    expect(starts[1].began).not.toHaveBeenCalled();
  });

  it("cancels a start that is still waiting, and only that", async () => {
    const gate = createStartGate(1);
    const first = held();
    const second = held();
    const third = held();
    void gate.run("a", first.start);
    const cancelled = gate.run("b", second.start);
    void gate.run("c", third.start);
    await settle();
    expect(gate.cancel("b")).toBe(true);
    await expect(cancelled).rejects.toBeInstanceOf(StartCancelled);
    expect(gate.waiting()).toEqual(["c"]);
    // A start that is already running is not the gate's to cancel.
    expect(gate.cancel("a")).toBe(false);
    expect(gate.cancel("nobody")).toBe(false);
    first.finish();
    gate.ready("a");
    await settle();
    expect(second.began).not.toHaveBeenCalled();
    expect(third.began).toHaveBeenCalledTimes(1);
  });

  it("runs the app's own helpers at once without taking a place", async () => {
    const gate = createStartGate(1);
    const chat = held();
    const helper = held();
    const waiting = held();
    void gate.run("a", chat.start);
    void gate.run("monocode-claude-text", helper.start, { exempt: true });
    void gate.run("b", waiting.start);
    await settle();
    expect(helper.began).toHaveBeenCalledTimes(1);
    expect(gate.active()).toBe(1);
    expect(gate.waiting()).toEqual(["b"]);
  });

  it("gives two starts for one chat a place each, in order", async () => {
    const gate = createStartGate(1);
    const first = held();
    const second = held();
    void gate.run("a", first.start);
    void gate.run("a", second.start);
    await settle();
    expect(second.began).not.toHaveBeenCalled();
    first.finish();
    gate.ready("a");
    await settle();
    expect(second.began).toHaveBeenCalledTimes(1);
    expect(gate.active()).toBe(1);
  });

  it("frees the place when the agent says it is ready before its start has finished", async () => {
    const gate = createStartGate(1);
    const first = held();
    const second = held();
    void gate.run("a", first.start);
    void gate.run("b", second.start);
    await settle();
    gate.ready("a");
    await settle();
    // Ready or not, the place is held until the start itself is over.
    expect(second.began).not.toHaveBeenCalled();
    first.finish();
    await settle();
    expect(second.began).toHaveBeenCalledTimes(1);
    expect(gate.active()).toBe(1);
  });

  it("starts the waiting chat the app points at first, asked again each time a place frees", async () => {
    let shown = "c";
    const gate = createStartGate(1, { first: (key) => key === shown });
    const starts = { a: held(), b: held(), c: held(), d: held() };
    for (const [key, each] of Object.entries(starts)) void gate.run(key, each.start);
    await settle();
    starts.a.finish();
    gate.ready("a");
    await settle();
    expect(starts.c.began).toHaveBeenCalledTimes(1);
    expect(gate.waiting()).toEqual(["b", "d"]);
    shown = "d";
    starts.c.finish();
    gate.ready("c");
    await settle();
    expect(starts.d.began).toHaveBeenCalledTimes(1);
    expect(starts.b.began).not.toHaveBeenCalled();
  });

  it("starts nothing by itself once everything is done", async () => {
    const gate = createStartGate(2);
    const only = held();
    const done = gate.run("a", only.start);
    await settle();
    only.finish();
    await done;
    await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
    expect(gate.active()).toBe(0);
    expect(gate.waiting()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
