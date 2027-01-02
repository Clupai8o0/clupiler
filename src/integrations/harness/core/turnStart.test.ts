import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configureChildBackend, killAllChildren, killChild, spawnChild, startHarnessBridge,
  stopAndWaitForSessionExit, waitingStarts,
} from "./child";
import { START_GATE_HOLD_MS } from "./startGate";
import { gate } from "./childStarts";
import { JsonRpcClient } from "./jsonRpc";
import { withAcpProbe } from "../providers/acp/acpAgent";
import { acpAdapter } from "../providers/acp/acpAdapter";
import { antigravityAdapter } from "../providers/antigravity/antigravityAdapter";
import { claudeAdapter } from "../providers/claude/claudeAdapter";
import { codexAdapter } from "../providers/codex/codexAdapter";
import { prepareCodexMonoContext } from "../providers/codex/codexStore";
import { cursorAdapter } from "../providers/cursor/cursorAdapter";
import { deepseekAdapter } from "../providers/deepseek/deepseekAdapter";
import { devinAdapter } from "../providers/devin/devinAdapter";
import { fxAdapter } from "../providers/fx/fxAdapter";
import { grokAdapter } from "../providers/grok/grokAdapter";
import { hermesAdapter } from "../providers/hermes/hermesAdapter";
import { ompAdapter } from "../providers/omp/ompAdapter";
import { openCodeAdapter } from "../providers/opencode/opencodeAdapter";
import { piAdapter } from "../providers/pi/piAdapter";
import { report } from "../../../platform/errors/report";

vi.mock("../../../platform/errors/report", () => ({ report: vi.fn() }));
vi.mock("../providers/devin/devinAuth", () => ({ readDevinApiKey: async () => null }));

const started: string[] = [];
const killed: string[] = [];
let finishSpawn: () => void;
const handlers = new Map<string, (event: { payload: never }) => void>();
configureChildBackend({
  async listen(name, handler) {
    handlers.set(name, handler);
    return () => { handlers.delete(name); };
  },
  async invoke<T>(command: string, args: Record<string, unknown> = {}) {
    const sessionId = String(args.sessionId);
    if (command === "harness_kill") {
      killed.push(sessionId);
    }
    if (command.startsWith("harness_resolve_")) {
      return { path: "agent", args: [] } as T;
    }
    if (command === "harness_exec") {
      return "opencode 1.14.19" as T;
    }
    if (command === "harness_spawn" || command === "harness_spawn_agent") {
      started.push(sessionId);
      if (sessionId === "failed-start" || (sessionId === "unconfirmed" && started.length > 4)) {
        throw new Error("Could not start");
      }
      if (sessionId === "late-start") {
        await new Promise<void>((resolve) => { finishSpawn = resolve; });
      }
      return started.length as T;
    }
    if (command === "codex_mono_store_prepare") {
      return { home: "/tmp", hasThread: false } as T;
    }
    if (command === "harness_write") {
      const { id } = JSON.parse(String(args.line));
      const line = JSON.stringify({ id, result: { protocolVersion: 1, config: {} } });
      handlers.get("harness-stdout")?.({ payload: { sessionId, line } as never });
    }
    return undefined as T;
  },
});

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  started.length = 0;
  killed.length = 0;
  await Promise.all(["a", "b", "c"].map((id) => spawnChild(id, "agent", [], "/tmp")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await killAllChildren();
  await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
  vi.useRealTimers();
});

it("lets added-agent probes and Codex storage run through a full queue", async () => {
  const helpers = Promise.allSettled([
    withAcpProbe("acp-test", "/tmp", async () => undefined),
    prepareCodexMonoContext({ sessionId: "chat", path: "agent", cwd: "/tmp" }),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(waitingStarts()).toEqual([]);
  expect(started).toContainEqual(expect.stringMatching(/^monocode-agent-probe-/));
  expect(started).toContainEqual(expect.stringMatching(/^monocode-codex-store-/));
  expect((await helpers).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
});

const input = {
  sessionId: "waiting", model: "default", cwd: "/tmp", text: "hi",
  runtimeMode: "supervised" as const, onEvent: vi.fn(),
};

it("cancels OpenCode before a place opens during teardown", async () => {
  const turn = openCodeAdapter.sendTurn(input);
  await vi.advanceTimersByTimeAsync(0);
  expect(waitingStarts()).toEqual(["waiting"]);
  const stop = openCodeAdapter.stopSession(input.sessionId);
  gate.ready("a");
  await Promise.all([stop, turn]);
  expect(started).toEqual(["a", "b", "c"]);
});

it("does not ask the app to kill a child that only waited here", async () => {
  const turn = Promise.allSettled([spawnChild("waiting", "agent", [], "/tmp")]);
  await killChild("waiting");
  expect((await turn)[0].status).toBe("rejected");
  expect(killed).toEqual([]);
});

it("reports one interruption when Stop wins the race with an added agent's start", async () => {
  const adapter = acpAdapter("acp-test");
  const onTurnResult = vi.fn();
  const turn = adapter.sendTurn({ ...input, onTurnResult });
  await vi.advanceTimersByTimeAsync(0);
  expect(waitingStarts()).toHaveLength(1);
  await adapter.cancelTurn(input.sessionId);
  await turn;
  await vi.advanceTimersByTimeAsync(0);
  expect(onTurnResult).toHaveBeenCalledExactlyOnceWith({ status: "interrupted" });
});

it("cleans up a Codex child that starts after Stop", async () => {
  gate.ready("a");
  const turn = Promise.allSettled([codexAdapter.sendTurn({ ...input, sessionId: "late-start" })]);
  await vi.advanceTimersByTimeAsync(0);
  expect(started.at(-1)).toBe("late-start");
  await codexAdapter.stopSession("late-start");
  killed.length = 0;
  finishSpawn();
  await turn;
  expect(killed).toEqual(["late-start"]);
});

it.each(["failure", "cancel", "kill", "abort"])("keeps an unconfirmed exit after a retry ends in %s", async (end) => {
  const release = startHarnessBridge();
  try {
    const sessionId = "unconfirmed";
    gate.ready("a");
    await spawnChild(sessionId, "agent", [], "/tmp");
    handlers.get("harness-exit")?.({ payload: { sessionId, pid: 4, code: 1, treeExited: false } as never });
    await expect(spawnChild(sessionId, "agent", [], "/tmp")).rejects.toThrow("Could not start");
    if (end === "abort") {
      const controller = new AbortController();
      const turn = cursorAdapter.sendTurn({ ...input, sessionId, signal: controller.signal });
      controller.abort();
      await turn;
    } else if (end !== "failure") {
      await spawnChild("other", "agent", [], "/tmp");
      const turn = cursorAdapter.sendTurn({ ...input, sessionId });
      await vi.advanceTimersByTimeAsync(0);
      expect(waitingStarts()).toEqual([sessionId]);
      if (end === "cancel") {
        await cursorAdapter.cancelTurn(sessionId);
      } else {
        await killChild(sessionId);
      }
      await turn;
    }
    await expect(stopAndWaitForSessionExit(sessionId, () => killChild(sessionId)))
      .rejects.toThrow("Child exit was not confirmed");
  } finally {
    release();
  }
});

it("does not wait for a failed spawn when stopping a queued retry", async () => {
  const sessionId = "failed-start";
  gate.ready("a");
  await expect(cursorAdapter.sendTurn({ ...input, sessionId })).rejects.toThrow("Could not start");
  await spawnChild("other", "agent", [], "/tmp");
  const retry = cursorAdapter.sendTurn({ ...input, sessionId });
  await vi.advanceTimersByTimeAsync(0);
  expect(waitingStarts()).toEqual([sessionId]);
  await stopAndWaitForSessionExit(sessionId, () => cursorAdapter.stopSession(sessionId));
  await retry;
});

it("reports a Codex spawn failure without killing a process by chat id", async () => {
  gate.ready("a");
  await expect(codexAdapter.sendTurn({ ...input, sessionId: "failed-start" }))
    .rejects.toThrow("Could not start");
  expect(report).toHaveBeenCalledOnce();
  expect(killed).toEqual([]);
});

it.each([codexAdapter, cursorAdapter, grokAdapter])("allows a new $id send as soon as Stop returns", async (adapter) => {
  const close = vi.spyOn(JsonRpcClient.prototype, "close");
  const first = adapter.sendTurn(input);
  await vi.advanceTimersByTimeAsync(0);
  await adapter.cancelTurn(input.sessionId);
  const second = adapter.sendTurn(input);
  await first;
  await vi.advanceTimersByTimeAsync(0);
  expect(waitingStarts()).toEqual(["waiting"]);
  await killAllChildren();
  await second;
  if (adapter === codexAdapter) {
    expect(new Set(close.mock.instances).size).toBe(2);
  }
});

it.each([piAdapter, ompAdapter, devinAdapter, antigravityAdapter, acpAdapter("acp-test")])(
  "does not kill an unstarted $id when the queue is cleared",
  async (adapter) => {
    const turn = adapter.sendTurn(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(waitingStarts()).toHaveLength(1);
    await killAllChildren();
    await turn;
    expect(killed).toEqual([]);
  },
);

it("gives an added agent its whole startup deadline after waiting", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const blockers = ["d", "e", "f"].map((key) => gate.run(key, () => pending));
  await vi.advanceTimersByTimeAsync(START_GATE_HOLD_MS);
  const agent = acpAdapter("acp-test");
  const result = Promise.allSettled([agent.sendTurn(input)]);
  try {
    await vi.advanceTimersByTimeAsync(45_001);
    expect(waitingStarts()).toHaveLength(1);
    await agent.cancelTurn(input.sessionId);
    expect((await result)[0].status).toBe("fulfilled");
  } finally {
    finish();
    await Promise.all(blockers);
  }
});

describe.each([
  claudeAdapter, codexAdapter, cursorAdapter, grokAdapter, piAdapter, ompAdapter, openCodeAdapter,
  fxAdapter, hermesAdapter, deepseekAdapter, devinAdapter, antigravityAdapter, acpAdapter("acp-test"),
])("$id waiting to start", (adapter) => {
  it("remembers a cancel during setup without an abort signal", async () => {
    const sessionId = adapter.id + "-setup";
    const sent = adapter.sendTurn({ ...input, sessionId });
    await adapter.cancelTurn(sessionId);
    await vi.advanceTimersByTimeAsync(0);
    expect(waitingStarts()).toEqual([]);
    await sent;
  });

  it("remembers an abort that arrived during setup", async () => {
    const controller = new AbortController();
    const sent = adapter.sendTurn({ ...input, signal: controller.signal });
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(waitingStarts()).toEqual([]);
    await sent;
  });

  it.each(["cancel", "stop", "abort"])("can %s and send again without a fault", async (action) => {
    const sessionId = adapter.id + "-" + action;
    const onEvent = vi.fn();
    const onTurnResult = vi.fn();
    const begin = async (signal?: AbortSignal) => {
      const sent = adapter.sendTurn({
        sessionId, signal, model: adapter.id + ":default", cwd: "/tmp", text: "hi",
        runtimeMode: "supervised", onEvent, onTurnResult,
      });
      const result = vi.fn();
      void sent.then(() => result("done"), (error) => result(error));
      await vi.advanceTimersByTimeAsync(0);
      expect(waitingStarts().map((key) => key.split("#")[0])).toEqual([sessionId]);
      return result;
    };

    const controller = new AbortController();
    const first = await begin(controller.signal);
    if (action === "cancel") {
      await adapter.cancelTurn(sessionId);
    } else if (action === "stop") {
      await adapter.stopSession(sessionId);
    } else {
      controller.abort();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(waitingStarts()).toEqual([]);
    expect(first).toHaveBeenCalledWith("done");
    expect(killed).toEqual([]);

    // A direct shutdown can reject the next start without calling the adapter first.
    onTurnResult.mockClear();
    const second = await begin();
    await killAllChildren();
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toHaveBeenCalledWith("done");
    expect(onTurnResult).toHaveBeenCalledWith({ status: "interrupted" });
    expect(started).toEqual(["a", "b", "c"]);
    expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session.error" }));
    expect(report).not.toHaveBeenCalled();
  });
});
