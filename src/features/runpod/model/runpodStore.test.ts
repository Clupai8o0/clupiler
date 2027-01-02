import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunpodSnapshot } from "./runpodApi";

const mocks = vi.hoisted(() => ({ changed: vi.fn(), state: vi.fn(), sync: vi.fn() }));
vi.mock("./runpodApi", () => ({ onRunpodChanged: mocks.changed, runpodState: mocks.state }));
vi.mock("./runpodOpenCode", () => ({ syncRunpodModel: mocks.sync }));

const snapshot = (rev: number, ready: string | null = null, now = rev) =>
  ({ rev, now, run: ready && { id: ready, phase: "ready" } }) as RunpodSnapshot;

let publish: (next: RunpodSnapshot) => void;
let store: typeof import("./runpodStore");

async function start(first: RunpodSnapshot) {
  mocks.changed.mockImplementation(async (apply) => void (publish = apply));
  mocks.state.mockResolvedValue(first);
  store = await import("./runpodStore");
  store.startRunpod();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.resetAllMocks();
  mocks.sync.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

it("keeps the newest snapshot, also when the clock was set back", async () => {
  await start(snapshot(5));
  publish(snapshot(4, null, 99));
  expect(store.runpodView().snapshot?.rev).toBe(5);
  publish(snapshot(6, null, 1));
  expect(store.runpodView().snapshot?.rev).toBe(6);
});

it("tries a failed menu change again without waiting for news, and a removal at once", async () => {
  mocks.sync.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ problem: "no OpenCode" });
  await start(snapshot(1));
  publish(snapshot(2, "run1"));
  await vi.advanceTimersByTimeAsync(0);
  expect(store.runpodView().menuProblem).toBe("no OpenCode");
  publish(snapshot(3, "run1"));
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.sync).toHaveBeenCalledTimes(3);
  expect(store.runpodView().menuProblem).toBeNull();

  mocks.sync.mockResolvedValueOnce({ problem: "busy" });
  publish(snapshot(4));
  expect(mocks.sync).toHaveBeenLastCalledWith(null);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.sync).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(mocks.sync).toHaveBeenCalledTimes(5);
});

it("looks every minute whether the model is still in the menu, until it is off", async () => {
  await start(snapshot(1, "run1"));
  expect(mocks.sync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(mocks.sync).toHaveBeenCalledTimes(3);
  expect(mocks.sync).toHaveBeenLastCalledWith("run1");
  publish(snapshot(2));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(mocks.sync).toHaveBeenCalledTimes(4);
  expect(mocks.sync).toHaveBeenLastCalledWith(null);
});

it("asks again soon while another window is adding the model, without calling it a problem", async () => {
  mocks.sync.mockResolvedValueOnce({ later: true });
  await start(snapshot(1, "run1"));
  expect(store.runpodView().menuProblem).toBeNull();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mocks.sync).toHaveBeenCalledTimes(2);
});
