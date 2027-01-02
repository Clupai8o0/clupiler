import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START_GATE_HOLD_MS, START_GATE_LIMIT, StartCancelled } from "./startGate";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: never }) => void>(),
  invoke: vi.fn(),
  report: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../../platform/errors/report", () => ({ report: mocks.report }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

async function loadChild() {
  vi.resetModules();
  return import("./child");
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** The ids the app core was asked to start, in order. */
function started(): string[] {
  return mocks.invoke.mock.calls
    .filter(([name]) => name === "harness_spawn" || name === "harness_spawn_agent")
    .map(([, args]) => (args as { sessionId: string }).sessionId);
}

function emit(name: string, payload: unknown) {
  mocks.handlers.get(name)?.({ payload: payload as never });
}

let nextPid = 100;

beforeEach(() => {
  vi.useFakeTimers();
  nextPid = 100;
  mocks.listen.mockImplementation(
    async (name: string, handler: (event: { payload: never }) => void) => {
      mocks.handlers.set(name, handler);
      return vi.fn();
    },
  );
  mocks.invoke.mockImplementation(async (name: string) => {
    if (name === "harness_spawn" || name === "harness_spawn_agent") {
      nextPid += 1;
      return nextPid;
    }
    return undefined;
  });
});

afterEach(() => {
  mocks.handlers.clear();
  mocks.invoke.mockReset();
  mocks.report.mockReset();
  mocks.listen.mockReset();
  vi.useRealTimers();
});

describe("starting agents a few at a time", () => {
  it("starts three agents at once and the next one when a started agent first speaks", async () => {
    const child = await loadChild();
    child.startHarnessBridge();
    await settle();
    const ids = ["chat-1", "chat-2", "chat-3", "chat-4", "chat-5"];
    for (const id of ids) void child.spawnChild(id, "agent", [], "/tmp");
    await settle();
    expect(started()).toEqual(ids.slice(0, START_GATE_LIMIT));

    emit("harness-stdout", { sessionId: "chat-2", line: "{}" });
    await settle();
    expect(started()).toEqual(ids.slice(0, 4));
    // The same agent speaking again frees nothing more.
    emit("harness-stdout", { sessionId: "chat-2", line: "{}" });
    await settle();
    expect(started()).toEqual(ids.slice(0, 4));
  });

  it("starts the next one after a moment when a started agent says nothing", async () => {
    const child = await loadChild();
    const ids = ["chat-1", "chat-2", "chat-3", "chat-4"];
    for (const id of ids) void child.spawnChild(id, "agent", [], "/tmp");
    await settle();
    expect(started()).toHaveLength(START_GATE_LIMIT);
    await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS - 1);
    expect(started()).toHaveLength(START_GATE_LIMIT);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(started()).toEqual(ids);
  });

  it("gives the place back when a started agent exits before it speaks", async () => {
    const child = await loadChild();
    child.startHarnessBridge();
    await settle();
    const ids = ["chat-1", "chat-2", "chat-3", "chat-4"];
    for (const id of ids) void child.spawnChild(id, "agent", [], "/tmp");
    await settle();
    emit("harness-exit", { sessionId: "chat-1", code: 1, pid: 101 });
    await settle();
    expect(started()).toEqual(ids);
  });

  it("starts an added agent through the same line", async () => {
    const child = await loadChild();
    for (const id of ["chat-1", "chat-2", "chat-3"]) void child.spawnChild(id, "agent", [], "/tmp");
    void child.spawnAddedAgent("chat-4#one", "added" as never, "/tmp");
    await settle();
    expect(started()).toEqual(["chat-1", "chat-2", "chat-3"]);
  });

  it("drops a waiting start when its chat is stopped, without reporting a fault", async () => {
    const child = await loadChild();
    for (const id of ["chat-1", "chat-2", "chat-3"]) void child.spawnChild(id, "agent", [], "/tmp");
    const waiting = child.spawnChild("chat-4", "agent", [], "/tmp");
    const refused = expect(waiting).rejects.toBeInstanceOf(StartCancelled);
    await settle();
    await child.killChild("chat-4");
    await refused;
    await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
    await settle();
    expect(started()).toEqual(["chat-1", "chat-2", "chat-3"]);
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it("starts the app's own helpers at once, without taking a place", async () => {
    const child = await loadChild();
    for (const id of ["chat-1", "chat-2", "chat-3"]) void child.spawnChild(id, "agent", [], "/tmp");
    for (const id of ["monocode-claude-text", "monocode-codex-usage"]) {
      expect(child.isAppHelperChild(id)).toBe(true);
      void child.spawnChild(id, "agent", [], "/tmp");
    }
    void child.spawnChild("chat-4", "agent", [], "/tmp");
    await settle();
    expect(started()).toEqual([
      "chat-1",
      "chat-2",
      "chat-3",
      "monocode-claude-text",
      "monocode-codex-usage",
    ]);
    expect(child.isAppHelperChild("chat-1")).toBe(false);
    expect(child.isAppHelperChild("0d7f2f0e-6a55-4d0e-9a3c-0f4f8f3f2a11")).toBe(false);
    expect(child.isAppHelperChild("0d7f2f0e-6a55-4d0e-9a3c-0f4f8f3f2a11#2")).toBe(false);
  });

  it("starts the chat on screen before the others that wait", async () => {
    const child = await loadChild();
    child.startHarnessBridge();
    await settle();
    child.setStartFirst((chatId) => chatId === "chat-6");
    const ids = ["chat-1", "chat-2", "chat-3", "chat-4", "chat-5", "chat-6#1"];
    for (const id of ids) void child.spawnChild(id, "agent", [], "/tmp");
    await settle();
    emit("harness-stdout", { sessionId: "chat-1", line: "{}" });
    await settle();
    expect(started()).toEqual(["chat-1", "chat-2", "chat-3", "chat-6#1"]);
    expect(child.waitingStarts()).toEqual(["chat-4", "chat-5"]);
  });
});
