import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BREAKER_SAMPLES, type BreakerSetting } from "./breaker";
import {
  BREAKER_EVERY_LOW_POWER_MS,
  BREAKER_EVERY_MS,
  startBreaker,
  type BreakerDeps,
} from "./breakerLoop";
import type { HealthProcess } from "./healthRows";

const GB = 1024 ** 3;

function proc(sessionId: string, memoryBytes: number, pid = 1): HealthProcess {
  return { pid, identity: `i${pid}`, sessionId, command: "agent", cpuPercent: 1, memoryBytes, agent: true };
}

function setup(over: Partial<BreakerDeps> = {}) {
  const state = {
    processes: [proc("big", 9 * GB), proc("small", 1 * GB, 2)] as HealthProcess[],
    setting: "half" as BreakerSetting,
    low: false,
    agents: true,
  };
  const deps = {
    readProcesses: vi.fn(async () => state.processes),
    totalMemoryBytes: vi.fn(async () => 16 * GB),
    chats: () => [
      { id: "big", title: "Big build" },
      { id: "small", title: "Small fix" },
    ],
    setting: () => state.setting,
    lowPower: () => state.low,
    hasAgents: () => state.agents,
    stopAndSleep: vi.fn(async () => "asleep" as const),
    tell: vi.fn(),
    ...over,
  } satisfies BreakerDeps;
  return { state, deps };
}

async function rounds(count: number, every = BREAKER_EVERY_MS) {
  for (let i = 0; i < count; i += 1) {
    await vi.advanceTimersByTimeAsync(every);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the memory breaker", () => {
  it("stops a chat that stays over the cap for three samples, once, and says which and how much", async () => {
    const { deps } = setup();
    const breaker = startBreaker(deps);
    await rounds(BREAKER_SAMPLES - 1);
    expect(deps.stopAndSleep).not.toHaveBeenCalled();
    await rounds(1);
    expect(deps.stopAndSleep).toHaveBeenCalledExactlyOnceWith("big");
    expect(deps.tell).toHaveBeenCalledExactlyOnceWith({
      chatId: "big",
      title: "Big build",
      memoryBytes: 9 * GB,
      capBytes: 8 * GB,
    });
    // Still over the cap in later samples (the stop has not landed yet): nothing more happens.
    await rounds(4);
    expect(deps.stopAndSleep).toHaveBeenCalledTimes(1);
    expect(deps.tell).toHaveBeenCalledTimes(1);
    breaker.stop();
  });

  it("counts a chat's agent and everything it started together", async () => {
    const { state, deps } = setup();
    state.processes = [proc("split", 5 * GB, 1), proc("split#2", 4 * GB, 2), proc("small", 1 * GB, 3)];
    const breaker = startBreaker({ ...deps, chats: () => [{ id: "split", title: "Split" }, { id: "small", title: "S" }] });
    await rounds(BREAKER_SAMPLES);
    expect(deps.stopAndSleep).toHaveBeenCalledExactlyOnceWith("split");
    breaker.stop();
  });

  it("starts over when the chat drops under the cap", async () => {
    const { state, deps } = setup();
    const breaker = startBreaker(deps);
    await rounds(BREAKER_SAMPLES - 1);
    state.processes = [proc("big", 2 * GB)];
    await rounds(1);
    state.processes = [proc("big", 9 * GB)];
    await rounds(BREAKER_SAMPLES - 1);
    expect(deps.stopAndSleep).not.toHaveBeenCalled();
    await rounds(1);
    expect(deps.stopAndSleep).toHaveBeenCalledTimes(1);
    breaker.stop();
  });

  it("can act on the same chat again only after it was woken", async () => {
    const { deps } = setup();
    const breaker = startBreaker(deps);
    await rounds(BREAKER_SAMPLES + 3);
    expect(deps.stopAndSleep).toHaveBeenCalledTimes(1);
    breaker.woke("big");
    await rounds(BREAKER_SAMPLES);
    expect(deps.stopAndSleep).toHaveBeenCalledTimes(2);
    breaker.stop();
  });

  it("samples nothing while no agent runs, when it is off, or after it is stopped", async () => {
    const { state, deps } = setup();
    state.agents = false;
    const breaker = startBreaker(deps);
    await rounds(3);
    expect(deps.readProcesses).not.toHaveBeenCalled();
    state.agents = true;
    state.setting = "off";
    await rounds(3);
    expect(deps.readProcesses).not.toHaveBeenCalled();
    state.setting = "half";
    await rounds(1);
    expect(deps.readProcesses).toHaveBeenCalledTimes(1);
    breaker.stop();
    await rounds(5);
    expect(deps.readProcesses).toHaveBeenCalledTimes(1);
  });

  it("samples every thirty seconds in power saving", async () => {
    const { state, deps } = setup();
    state.low = true;
    const breaker = startBreaker(deps);
    await vi.advanceTimersByTimeAsync(BREAKER_EVERY_LOW_POWER_MS - 1);
    expect(deps.readProcesses).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.readProcesses).toHaveBeenCalledTimes(1);
    breaker.stop();
  });

  it("follows the setting: three quarters of the Mac lets a nine gigabyte chat be", async () => {
    const { state, deps } = setup();
    state.setting = "three-quarters";
    const breaker = startBreaker(deps);
    await rounds(BREAKER_SAMPLES + 1);
    expect(deps.stopAndSleep).not.toHaveBeenCalled();
    breaker.stop();
  });

  it("uses a test cap when a smoke gives one", async () => {
    const { state, deps } = setup();
    state.processes = [proc("big", 300 * 1024 * 1024)];
    const breaker = startBreaker({ ...deps, capOverrideBytes: () => 100 * 1024 * 1024 });
    await rounds(BREAKER_SAMPLES);
    expect(deps.tell).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ chatId: "big", capBytes: 100 * 1024 * 1024 }),
    );
    breaker.stop();
  });

  it("leaves chats this window does not run alone, and does nothing when the Mac's memory is unknown", async () => {
    const { state, deps } = setup();
    state.processes = [proc("someone-else", 12 * GB)];
    const first = startBreaker(deps);
    await rounds(BREAKER_SAMPLES + 1);
    expect(deps.stopAndSleep).not.toHaveBeenCalled();
    first.stop();

    const unknown = setup({ totalMemoryBytes: vi.fn(async () => null) });
    const second = startBreaker(unknown.deps);
    await rounds(BREAKER_SAMPLES + 1);
    expect(unknown.deps.stopAndSleep).not.toHaveBeenCalled();
    second.stop();
  });

  it("keeps sampling after a read fails, and tries a chat again if it could not be stopped", async () => {
    const { deps } = setup();
    deps.readProcesses.mockRejectedValueOnce(new Error("ps failed"));
    deps.stopAndSleep.mockResolvedValueOnce("still-working" as never);
    const breaker = startBreaker(deps);
    await rounds(1 + BREAKER_SAMPLES);
    expect(deps.stopAndSleep).toHaveBeenCalledTimes(1);
    // It did not stop: no notice yet, and the next three samples over the cap try once more.
    expect(deps.tell).not.toHaveBeenCalled();
    await rounds(BREAKER_SAMPLES);
    expect(deps.stopAndSleep).toHaveBeenCalledTimes(2);
    expect(deps.tell).toHaveBeenCalledTimes(1);
    breaker.stop();
  });
});
