import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configureChildBackend, killAllChildren, killChild, spawnChild, startHarnessBridge,
  stopAndWaitForSessionExit, waitingStarts, watchChild,
} from "./child";
import { cancelWaitingStart } from "./childStarts";
import { configureHarnessIdlePark, resetHarnessIdlePark } from "./registry";
import { START_GATE_HOLD_MS, StartCancelled } from "./startGate";

const started: string[] = [];
const handlers = new Map<string, (event: { payload: never }) => void>();
configureChildBackend({
  async invoke<T>(command: string, args?: Record<string, unknown>) {
    if (command === "harness_spawn") {
      started.push(String(args?.sessionId));
    }
    return started.length as T;
  },
  async listen(name, handler) {
    handlers.set(name, handler);
    return () => { handlers.delete(name); };
  },
});

function emit(name: string, payload: unknown) {
  handlers.get(name)?.({ payload: payload as never });
}

function start(id: string) {
  return spawnChild(id, "agent", [], "/tmp");
}

let release: () => void;
beforeEach(async () => {
  vi.useFakeTimers();
  started.length = 0;
  release = startHarnessBridge();
  await Promise.all(["a", "b", "c"].map(start));
});

afterEach(async () => {
  resetHarnessIdlePark();
  await killAllChildren();
  release();
  await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
  vi.useRealTimers();
});

describe("waiting for an agent", () => {
  it("checks the visible chat when a place opens and forgets it on reset", async () => {
    let visible = "later";
    configureHarnessIdlePark({ limit: () => 0, keep: (id) => id === visible });
    const all = Promise.all(["next", "later", "shown#2"].map(start));
    visible = "shown";
    emit("harness-stdout", { sessionId: "a", lines: ["one", "two"] });
    expect(started).toEqual(["a", "b", "c", "shown#2"]);
    resetHarnessIdlePark();
    visible = "later";
    emit("harness-stdout", { sessionId: "b", line: "ready" });
    expect(started.at(-1)).toBe("next");
    emit("harness-stdout", { sessionId: "c", line: "ready" });
    await all;
  });

  it("opens one place on the first event, even in a batch", async () => {
    const all = Promise.all(["d", "e"].map(start));
    emit("harness-sse", { sessionId: "a", events: [] });
    expect(started).toHaveLength(3);
    emit("harness-sse", { sessionId: "a", events: ["one", "two"] });
    emit("harness-sse", { sessionId: "a", data: "three" });
    expect(started).toEqual(["a", "b", "c", "d"]);
    emit("harness-sse", { sessionId: "b", data: "one" });
    await all;
    expect(started.at(-1)).toBe("e");
  });

  it("ignores the exit of an older process for the same chat", async () => {
    const next = start("d");
    emit("harness-exit", { sessionId: "a", pid: 99, code: 0 });
    expect(started).toHaveLength(3);
    emit("harness-exit", { sessionId: "a", pid: 1, code: 0 });
    await next;
  });

  it("checks an early exit against the pid once the start answers", async () => {
    const next = start("d");
    const last = start("e");
    emit("harness-stdout", { sessionId: "a", line: "ready" });
    emit("harness-exit", { sessionId: "d", pid: 99, code: 0 });
    await next;
    expect(waitingStarts()).toEqual(["e"]);
    emit("harness-exit", { sessionId: "d", pid: 4, code: 0 });
    emit("harness-exit", { sessionId: "e", pid: 5, code: 0 });
    await last;
    await start("f");
    expect(started.at(-1)).toBe("f");
  });

  it.each(["early", "normal"])("forgets a confirmed %s exit before a retry waits", async (when) => {
    const previous = start("d");
    emit("harness-stdout", { sessionId: "a", line: "ready" });
    if (when === "normal") {
      await previous;
    }
    emit("harness-exit", { sessionId: "d", pid: 4, code: 0, treeExited: true });
    await previous;
    await start("e");
    const retry = Promise.allSettled([start("d")]);
    expect(waitingStarts()).toEqual(["d"]);
    await stopAndWaitForSessionExit("d", () => killChild("d"));
    expect((await retry)[0]).toMatchObject({ status: "rejected", reason: expect.any(StartCancelled) });
  });

  it("detaches the listener a waiting adapter installed before Stop", async () => {
    const line = vi.fn();
    watchChild("d", line, vi.fn());
    const result = Promise.allSettled([start("d")]);
    cancelWaitingStart("d");
    await result;
    emit("harness-stdout", { sessionId: "d", line: "late" });
    expect(line).not.toHaveBeenCalled();
  });

  it("does not wait for an exit from a chat that never got a process", async () => {
    const result = Promise.allSettled([start("d#1")]);
    await stopAndWaitForSessionExit("d", () => killChild("d#1"));
    expect((await result)[0]).toMatchObject({ status: "rejected", reason: expect.any(StartCancelled) });
  });

  it("cancels waiting starts when the last bridge closes", async () => {
    const result = Promise.allSettled([start("d")]);
    release();
    release = () => {};
    await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
    expect((await result)[0]).toMatchObject({ status: "rejected", reason: expect.any(StartCancelled) });
    expect(started).toEqual(["a", "b", "c"]);
  });

  it("cancels every waiting start on shutdown", async () => {
    const results = Promise.allSettled(["d", "e#1", "f"].map(start));
    await killAllChildren();
    await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
    for (const result of await results) {
      expect(result).toMatchObject({ status: "rejected", reason: expect.any(StartCancelled) });
    }
    expect(waitingStarts()).toEqual([]);
    expect(started).toEqual(["a", "b", "c"]);
  });
});
