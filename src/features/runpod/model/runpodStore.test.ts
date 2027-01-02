import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunpodRun, RunpodSnapshot } from "./runpodApi";

const mocks = vi.hoisted(() => ({ changed: vi.fn(), state: vi.fn(), sync: vi.fn(), told: vi.fn() }));
vi.mock("./runpodApi", () => ({ onRunpodChanged: mocks.changed, runpodState: mocks.state, runpodTold: mocks.told }));
vi.mock("./runpodOpenCode", () => ({ syncRunpodModel: mocks.sync }));

const snapshot = (rev: number, ready: string | null = null, now = rev) =>
  ({ rev, now, past: [], run: ready && { id: ready, phase: "ready", quote: { setup: { kind: "text" } } } }) as RunpodSnapshot;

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

const run = {
  id: "my-run", chat: "here", quote: { setup: { model: "owner/Writer" } },
  phase: "ready", readyAt: 5, steps: [], told: false,
} as RunpodRun;

it("announces pictures only in the asking chat and clears any old text model from OpenCode", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  const disconnect = connectRunpodChats({ open: () => true, submit });
  mocks.told.mockResolvedValue(true);
  await start(snapshot(1, "old-text"));
  const setup = { ...run.quote.setup, kind: "image" as const, model: "Comfy-Org/Z-Image-Turbo" };
  const picture = { ...run, quote: { ...run.quote, setup } };
  publish({ ...snapshot(2), run: picture });
  await vi.advanceTimersByTimeAsync(120_000);
  publish({ ...snapshot(3), run: picture });
  expect(submit).toHaveBeenCalledExactlyOnceWith("here",
    "Z-Image-Turbo is ready to make pictures (run my-run). Use runpod.image to make them.",
    [], expect.objectContaining({ appRequestId: "runpod-my-run" }));
  expect(mocks.sync.mock.calls).toEqual([["old-text"], [null]]);
  disconnect();
});

it("only claims a notice with the chat open, even if the tab opens after the last reading", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  mocks.told.mockResolvedValue(true);
  await start({ ...snapshot(2), run });
  expect(mocks.told).not.toHaveBeenCalled();
  const close = connectRunpodChats({ open: (id) => id === "other", submit });
  publish({ ...snapshot(3), run });
  close();
  expect(mocks.told).not.toHaveBeenCalled();
  const disconnect = connectRunpodChats({ open: (id) => id === "here", submit });
  publish({ ...snapshot(4), run });
  publish({ ...snapshot(5), run: { ...run, told: true } });
  await vi.advanceTimersByTimeAsync(0);
  publish({ ...snapshot(6), run });
  expect(mocks.told.mock.calls).toEqual([[run.id, false], [run.id, true]]);
  expect(submit).toHaveBeenCalledExactlyOnceWith("here",
    "The GPU you asked for is ready: Writer (run my-run). Carry on with what you needed it for.",
    [], { appRequestId: "runpod-my-run", followsUp: true, followUpBehavior: "queue" });
  disconnect();
});

it("waits for another window's claim and ignores old snapshots, page starts and unfinished runs", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  connectRunpodChats({ open: () => true, submit });
  mocks.told.mockResolvedValue(false);
  await start(snapshot(2));
  publish({ ...snapshot(1), run });
  publish({ ...snapshot(3), run: { ...run, phase: "starting" }, past: [
    { ...run, id: "page", chat: null, phase: "failed" },
    { ...run, id: "already", told: true },
  ] });
  expect(mocks.told).not.toHaveBeenCalled();
  publish({ ...snapshot(4), run });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.told).toHaveBeenCalledExactlyOnceWith(run.id, false);
  expect(submit).not.toHaveBeenCalled();
  // That window closed before the chat had it.
  mocks.told.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(61_000);
  expect(submit).toHaveBeenCalledOnce();
});

it("tells a chat what failed or why a run stopped early, including a past run", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  connectRunpodChats({ open: () => true, submit });
  mocks.told.mockResolvedValue(true);
  await start({
    ...snapshot(1),
    run: { ...run, phase: "failed", note: "Out of memory.\nLog line", log: "More logs" },
    past: [{ ...run, chat: "second", id: "earlier", readyAt: null, phase: "stopped", stopReason: "limit" },
      { ...run, chat: "third", id: "missed", phase: "stopped", stopReason: "quiet" }],
  });
  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit).toHaveBeenCalledWith("third", "The GPU for Writer was ready and is off again. Nothing used it.", [], expect.anything());
  expect(submit).toHaveBeenCalledWith("here", "The GPU run for Writer failed. Out of memory.", [], expect.anything());
  expect(submit).toHaveBeenCalledWith("second", "The GPU for Writer turned off before it was ready. It reached its spending limit.",
    [], expect.objectContaining({ appRequestId: "runpod-earlier" }));
});

it("tries again if the chat closes or refuses during the claim, and marks it only after the chat has it", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  await start(snapshot(1));
  const close = connectRunpodChats({ open: () => true, submit });
  mocks.told.mockResolvedValue(true);
  publish({ ...snapshot(2), run });
  close();
  await vi.advanceTimersByTimeAsync(0);
  expect(submit).not.toHaveBeenCalled();
  expect(mocks.told.mock.calls).toEqual([[run.id, false]]);
  submit.mockReturnValueOnce(false);
  connectRunpodChats({ open: () => true, submit });
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.told).not.toHaveBeenCalledWith(run.id, true);
  // No later update comes for a run that is over.
  await vi.advanceTimersByTimeAsync(61_000);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(mocks.told).toHaveBeenLastCalledWith(run.id, true);
});
