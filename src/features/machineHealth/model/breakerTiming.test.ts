import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pendingBreakerTrip, startBreaker, type BreakerDeps } from "./breakerLoop";
import type { HealthProcess } from "./healthRows";

const rows = ["a", "b"].map((sessionId, pid) => ({
  sessionId, pid, identity: sessionId, command: "agent", agent: true, memoryBytes: 90, cpuPercent: 0,
}));

function setup() {
  const readProcesses = vi.fn(async () => rows);
  const stopAndSleep = vi.fn(async (_id: string) => "asleep" as const);
  const tell = vi.fn();
  const deps: BreakerDeps = {
    readProcesses, stopAndSleep, tell,
    hasAgents: () => true,
    chats: () => rows.map(({ sessionId: id }) => ({ id, title: id })),
    totalMemoryBytes: async () => 100,
    setting: () => "half",
    lowPower: () => false,
  };
  return { deps, readProcesses, stopAndSleep, tell };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("checks power saving each tick and gives each trip its own retry", async () => {
  const { deps, readProcesses, stopAndSleep, tell } = setup();
  stopAndSleep.mockRejectedValueOnce(new Error("stop failed"));
  const loop = startBreaker(deps);
  deps.lowPower = () => true;
  await vi.advanceTimersByTimeAsync(69_999);
  expect(readProcesses).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(tell).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "b" }));
  await vi.advanceTimersByTimeAsync(90_000);
  expect(stopAndSleep.mock.calls.flat()).toEqual(["a", "b", "a"]);
  expect(tell).toHaveBeenCalledTimes(2);
  loop.stop();
});

it("never overlaps slow reads or acts on a late result after stop", async () => {
  const { deps, readProcesses, stopAndSleep } = setup();
  const loop = startBreaker(deps);
  await vi.advanceTimersByTimeAsync(20_000);
  let finish!: (value: HealthProcess[]) => void;
  readProcesses.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(readProcesses).toHaveBeenCalledTimes(3);
  loop.stop();
  finish(rows);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(stopAndSleep).not.toHaveBeenCalled();
  expect(readProcesses).toHaveBeenCalledTimes(3);
});

it("lets a send wait for its own stop and note without delaying unrelated sends", async () => {
  const { deps, tell } = setup();
  let finish!: (value: "asleep") => void;
  deps.stopAndSleep = (id) => id === "a" ? new Promise((done) => { finish = done; }) : Promise.resolve("asleep");
  const loop = startBreaker(deps);
  await vi.advanceTimersByTimeAsync(30_000);
  const pending = pendingBreakerTrip("a");
  expect(pending).toBeDefined();
  expect(pendingBreakerTrip("b")).toBeUndefined();
  expect(tell).toHaveBeenCalledTimes(1);
  finish("asleep");
  await pending;
  expect(tell).toHaveBeenCalledTimes(2);
  expect(pendingBreakerTrip("a")).toBeUndefined();
  loop.stop();
});

it("starts a fresh count after a manual sleep and wake between ticks", async () => {
  const { deps, stopAndSleep } = setup();
  const loop = startBreaker(deps);
  await vi.advanceTimersByTimeAsync(20_000);
  loop.woke("a");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(stopAndSleep).toHaveBeenCalledExactlyOnceWith("b");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(stopAndSleep).toHaveBeenLastCalledWith("a");
  loop.stop();
});

it.each(["off", "no agents", "new limit"])("starts a fresh count after %s", async (why) => {
  const { deps, stopAndSleep } = setup();
  const loop = startBreaker(deps);
  await vi.advanceTimersByTimeAsync(20_000);
  deps.setting = () => why === "off" ? "off" : why === "new limit" ? "three-quarters" : "half";
  deps.hasAgents = () => why !== "no agents";
  await vi.advanceTimersByTimeAsync(10_000);
  deps.hasAgents = () => true;
  deps.setting = () => "half";
  await vi.advanceTimersByTimeAsync(20_000);
  expect(stopAndSleep).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(stopAndSleep).toHaveBeenCalledTimes(2);
  loop.stop();
});
