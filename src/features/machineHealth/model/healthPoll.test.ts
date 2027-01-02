import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_POLL_LOW_POWER_MS, HEALTH_POLL_MS, startHealthPoll } from "./healthPoll";
import type { HealthProcess } from "./healthRows";

function proc(pid: number): HealthProcess {
  return { pid, identity: `i${pid}`, sessionId: "a", command: "agent", cpuPercent: 1, memoryBytes: 10, agent: true };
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

describe("reading the numbers while the health panel is open", () => {
  it("reads at once, then every three seconds", async () => {
    const read = vi.fn(async () => [proc(1)]);
    const onRows = vi.fn();
    const stop = startHealthPoll({ read, lowPower: () => false, onRows });
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(onRows).toHaveBeenLastCalledWith([proc(1)]);
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS - 1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("waits for a slow read before it times the next one", async () => {
    let finish!: (rows: HealthProcess[]) => void;
    const read = vi.fn(() => new Promise<HealthProcess[]>((done) => (finish = done)));
    const stop = startHealthPoll({ read, lowPower: () => false, onRows: () => undefined });
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
    finish([]);
    await settle();
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("reads every twelve seconds in power saving, asked again each round", async () => {
    let low = true;
    const read = vi.fn(async () => []);
    const stop = startHealthPoll({ read, lowPower: () => low, onRows: () => undefined });
    await settle();
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_LOW_POWER_MS - 1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    low = false;
    await settle();
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_LOW_POWER_MS);
    // The round timed in power saving ends first; the ones after it are three seconds apart.
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(3);
    stop();
  });

  it("reads nothing once the panel is closed, and drops a read that comes back late", async () => {
    let finish!: (rows: HealthProcess[]) => void;
    const read = vi.fn(() => new Promise<HealthProcess[]>((done) => (finish = done)));
    const onRows = vi.fn();
    const stop = startHealthPoll({ read, lowPower: () => false, onRows });
    stop();
    finish([proc(1)]);
    await settle();
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS * 4);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onRows).not.toHaveBeenCalled();
  });

  it("says when a read fails and keeps going", async () => {
    const read = vi
      .fn<() => Promise<HealthProcess[]>>()
      .mockRejectedValueOnce(new Error("ps failed"))
      .mockResolvedValue([proc(2)]);
    const onRows = vi.fn();
    const onError = vi.fn();
    const stop = startHealthPoll({ read, lowPower: () => false, onRows, onError });
    await settle();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRows).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS);
    expect(onRows).toHaveBeenLastCalledWith([proc(2)]);
    stop();
  });
});
