import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunpodRun, RunpodSnapshot } from "./runpodApi";

const mocks = vi.hoisted(() => ({ changed: vi.fn(), state: vi.fn(), sync: vi.fn(), remove: vi.fn(), entries: vi.fn(), told: vi.fn() }));
vi.mock("./runpodApi", () => ({ onRunpodChanged: mocks.changed, runpodState: mocks.state, runpodTold: mocks.told }));
vi.mock("./runpodOpenCode", () => ({ syncRunpodModel: mocks.sync, removeRunpodModel: mocks.remove, savedRunpodModels: mocks.entries }));

const snapshot = (rev: number, ready: string | null = null, now = rev) =>
  ({ rev, now, past: [], runs: ready ? [{ id: ready, phase: "ready", quote: { setup: { kind: "text" } } }] : [] }) as RunpodSnapshot;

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
  mocks.entries.mockReturnValue([]);
  mocks.remove.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

it("keeps the newest snapshot, also when the clock was set back", async () => {
  await start(snapshot(5));
  publish(snapshot(4, null, 99));
  expect(store.runpodView().snapshot?.rev).toBe(5);
  publish(snapshot(6, null, 1));
  expect(store.runpodView().snapshot?.rev).toBe(6);
});

it("does not change settings before a successful snapshot and cleans up a crash once", async () => {
  mocks.changed.mockImplementation(async (apply) => void (publish = apply));
  mocks.state.mockRejectedValue(new Error("No snapshot"));
  mocks.entries.mockReturnValue([{ id: "old", runId: "ended" }]);
  store = await import("./runpodStore");
  store.startRunpod();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.entries).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
  publish(snapshot(1));
  await vi.advanceTimersByTimeAsync(0);
  publish(snapshot(2));
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("old", "ended");
});

it("tries again when it can't listen for updates", async () => {
  mocks.changed.mockRejectedValueOnce(new Error("no events"));
  mocks.state.mockRejectedValueOnce(new Error("damaged"));
  store = await import("./runpodStore");
  store.startRunpod();
  await vi.advanceTimersByTimeAsync(0);
  expect(store.runpodView().error).toBe("damaged");
  mocks.changed.mockImplementation(async (apply) => void (publish = apply));
  mocks.state.mockResolvedValue(snapshot(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.changed).toHaveBeenCalledTimes(2);
  expect(store.runpodView().error).toBeNull();
});

it("asks again when only the reading failed", async () => {
  mocks.changed.mockImplementation(async (apply) => void (publish = apply));
  mocks.state.mockRejectedValueOnce(new Error("disk full"));
  store = await import("./runpodStore");
  store.startRunpod();
  await vi.advanceTimersByTimeAsync(0);
  expect(store.runpodView().error).toBe("disk full");
  mocks.state.mockResolvedValue(snapshot(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.runpodView().error).toBeNull();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(mocks.state).toHaveBeenCalledTimes(2);
});

it("retries each menu independently, including after a stop", async () => {
  mocks.sync.mockResolvedValueOnce({ problem: "no OpenCode" });
  await start(snapshot(1, "run1"));
  const both = { ...snapshot(2), runs: [...snapshot(2, "run1").runs, ...snapshot(2, "run2").runs] };
  publish(both);
  publish(both);
  await vi.advanceTimersByTimeAsync(0);
  expect(store.runpodView().menuProblems.get("run1")).toBe("no OpenCode");
  expect(store.runpodView().menuProblems.has("run2")).toBe(false);
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.sync).toHaveBeenCalledTimes(4);
  expect(store.runpodView().menuProblems.size).toBe(0);
  mocks.entries.mockReturnValue([{ id: "first", runId: "run1" }, { id: "second", runId: "run2" }]);
  mocks.remove.mockResolvedValueOnce({ problem: "busy" });
  publish(snapshot(3, "run2"));
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("first", "run1");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.remove).toHaveBeenCalledTimes(2);
  expect(mocks.sync).toHaveBeenCalledTimes(5);
  expect(mocks.sync.mock.calls.at(-1)?.[0]).toBe("run2");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.remove).toHaveBeenCalledTimes(2);
});

it("asks again soon while another window is adding the model, without calling it a problem", async () => {
  mocks.sync.mockResolvedValueOnce({ later: true });
  await start(snapshot(1, "run1"));
  expect(store.runpodView().menuProblems.size).toBe(0);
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
  mocks.entries.mockReturnValue([{ id: "old", runId: "old-text" }]);
  publish({ ...snapshot(2), runs: [picture] });
  await vi.advanceTimersByTimeAsync(120_000);
  publish({ ...snapshot(3), runs: [picture] });
  expect(submit).toHaveBeenCalledExactlyOnceWith("here",
    "Z-Image-Turbo is ready to make pictures (run my-run). Use runpod.image to make them.",
    [], expect.objectContaining({ appRequestId: "runpod-my-run" }));
  expect(mocks.sync).toHaveBeenCalledOnce();
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("old", "old-text");
  disconnect();
});

it("only claims a notice with the chat open, even if the tab opens after the last reading", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  mocks.told.mockResolvedValue(true);
  await start({ ...snapshot(2), runs: [run] });
  expect(mocks.told).not.toHaveBeenCalled();
  const close = connectRunpodChats({ open: (id) => id === "other", submit });
  publish({ ...snapshot(3), runs: [run] });
  close();
  expect(mocks.told).not.toHaveBeenCalled();
  const disconnect = connectRunpodChats({ open: (id) => id === "here", submit });
  publish({ ...snapshot(4), runs: [run] });
  publish({ ...snapshot(5), runs: [{ ...run, told: true }] });
  await vi.advanceTimersByTimeAsync(0);
  publish({ ...snapshot(6), runs: [run] });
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
  publish({ ...snapshot(1), runs: [run] });
  publish({ ...snapshot(3), runs: [{ ...run, phase: "starting" }], past: [
    { ...run, id: "page", chat: null, phase: "failed" },
    { ...run, id: "already", told: true },
  ] });
  expect(mocks.told).not.toHaveBeenCalled();
  publish({ ...snapshot(4), runs: [run] });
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
    past: [{ ...run, phase: "failed", note: "Out of memory.\nLog line", log: "More logs" },
      { ...run, chat: "second", id: "earlier", readyAt: null, phase: "stopped", stopReason: "limit" },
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
  publish({ ...snapshot(2), runs: [run] });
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

it("tells one chat about both runs once and never reports a ready model after a stop request", async () => {
  const { connectRunpodChats } = await import("./runpodNotices");
  const submit = vi.fn(() => true);
  const disconnect = connectRunpodChats({ open: () => true, submit });
  mocks.told.mockResolvedValue(true);
  const runs = [run, { ...run, id: "another" }, { ...run, id: "ending", stopWanted: "user" as const }];
  await start({ ...snapshot(1), runs });
  publish({ ...snapshot(2), runs });
  await vi.advanceTimersByTimeAsync(0);
  expect(submit.mock.calls.map((args) => args[3].appRequestId)).toEqual(["runpod-my-run", "runpod-another"]);
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  disconnect();
});

it("drops this window's stopped provider even if another window cleared the shared mark first", async () => {
  mocks.entries.mockReturnValue([{ id: "first", runId: "one" }]);
  await start(snapshot(1, "one"));
  mocks.entries.mockReturnValue([]);
  publish(snapshot(2));
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("first", "one");
});
