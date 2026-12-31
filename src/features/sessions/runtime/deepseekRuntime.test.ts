// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHarness, type HarnessAdapter } from "../../../integrations/harness/core/registry";
import { newSession, type QueuedMessage, type Session } from "../model/session";
import {
  adoptWindowQueue,
  ensureRuntime,
  owningRuntime,
  resetRuntimes,
  runtimeAbilities,
  runtimeNotice,
  saveRuntimeState,
  takeOverMovedQueue,
  usesSessionRuntime,
  type AppTurnHooks,
} from "./appRuntimes";
import { BUSY_PHASES, type PortTurnResult, type TurnSink } from "./runtimeTypes";

// DeepSeek as the app registers it: no mid-turn message, its own compaction.
const deepseekAdapter: HarnessAdapter = {
  id: "deepseek",
  live: true,
  canSteer: false,
  async sendTurn() {},
  async steerTurn() {
    throw new Error("DeepSeek cannot take a message mid-turn");
  },
  async cancelTurn() {},
  respondApproval() {},
  async stopSession() {},
  async forgetSession() {},
  bindSession() {},
  async compactContext() {},
};
registerHarness(deepseekAdapter);

const message = (id: string, text = id): QueuedMessage => ({ id, text, attachments: [] });
const deepseekSession = (extra: Partial<Session> = {}): Session => ({
  ...newSession("deepseek", "/project"),
  ...extra,
});

function hooks(overrides: Partial<AppTurnHooks> = {}) {
  const turns: {
    request: QueuedMessage;
    sink: TurnSink;
    finish: (result: PortTurnResult) => void;
  }[] = [];
  const steered: QueuedMessage[] = [];
  const value: AppTurnHooks = {
    startTurn: (_id, request, sink) =>
      new Promise((resolve) => {
        turns.push({ request, sink, finish: resolve });
      }),
    steerTurn: async (_id, request) => {
      steered.push(request);
    },
    cancelTurn: async () => {},
    killTurn: async () => {},
    respondApproval: () => {},
    respondQuestion: () => {},
    changed: () => {},
    ...overrides,
  };
  return { value, turns, steered };
}

beforeEach(() => {
  localStorage.clear();
  resetRuntimes();
});
afterEach(() => {
  resetRuntimes();
});

describe("DeepSeek runtime glue", () => {
  it("runs local DeepSeek chats on the runtime, with what DeepSeek can do", () => {
    expect(usesSessionRuntime({ harness: "deepseek" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "deepseek" }, true)).toBe(false);
    expect(runtimeAbilities("deepseek")).toEqual({ steer: false, stop: "kill", limitFromError: true });
  });

  it("keeps Claude's job tooling off and DeepSeek's own compaction on", async () => {
    const compactTurn = vi.fn(async () => ({ status: "completed" as const }));
    const watchSession = vi.fn(() => () => undefined);
    const stopJob = vi.fn(async () => undefined);
    const { value } = hooks({ compactTurn, watchSession, stopJob });
    const runtime = ensureRuntime(deepseekSession(), () => value);
    expect(watchSession).not.toHaveBeenCalled();
    expect(runtime.dispatch({ type: "job.stop", id: "job-1" })).toMatchObject({
      accepted: false,
      reason: "unknown-job",
    });
    expect(stopJob).not.toHaveBeenCalled();
    expect(runtime.dispatch({ type: "compact" }).accepted).toBe(true);
    await vi.waitFor(() => expect(compactTurn).toHaveBeenCalledOnce());
  });

  it("settles every turn ending into the right result", async () => {
    // Normal end.
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(deepseekSession(), () => value);
      runtime.dispatch({ type: "send", message: message("ok") });
      turns[0].sink.accepted();
      turns[0].finish({ status: "completed" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("idle"));
      expect(runtime.snapshot().lastEnding?.status).toBe("completed");
    }
    // Failed start: never accepted.
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(deepseekSession(), () => value);
      runtime.dispatch({ type: "send", message: message("start") });
      turns[0].finish({ status: "failed", error: "no binary" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtime.snapshot().failure).toMatchObject({
        kind: "start",
        message: "DeepSeek couldn't start: no binary",
      });
    }
    // Crash after acceptance.
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(deepseekSession(), () => value);
      runtime.dispatch({ type: "send", message: message("crash") });
      turns[0].sink.accepted();
      turns[0].sink.event({ type: "session.error", message: "child died" });
      turns[0].finish({ status: "failed", error: "child died" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtime.snapshot().failure).toMatchObject({
        kind: "crash",
        message: "DeepSeek stopped unexpectedly: child died",
      });
    }
    // A usage limit comes as a plain error (DeepSeek has no limit event).
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(deepseekSession(), () => value);
      runtime.dispatch({ type: "send", message: message("limit") });
      turns[0].sink.accepted();
      turns[0].sink.event({ type: "session.error", message: "Usage limit reached" });
      turns[0].finish({ status: "failed", error: "Usage limit reached" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtime.snapshot().failure).toMatchObject({
        kind: "limit",
        message: "DeepSeek hit its usage limit.",
      });
      expect(runtimeNotice(runtime.snapshot())?.text).toContain("DeepSeek");
    }
  });

  it("makes a follow-up wait its turn: DeepSeek takes nothing mid-turn", async () => {
    const { value, turns, steered } = hooks();
    const runtime = ensureRuntime(deepseekSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("follow"), mode: "steer" });
    runtime.dispatch({ type: "send", message: message("later"), mode: "steer" });
    await Promise.resolve();
    expect(steered).toEqual([]);
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["follow", "later"]);
    turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(turns.map((t) => t.request.id)).toEqual(["first", "follow"]));
    turns[1].sink.accepted();
    turns[1].finish({ status: "completed" });
    await vi.waitFor(() =>
      expect(turns.map((t) => t.request.id)).toEqual(["first", "follow", "later"]),
    );
    expect(steered).toEqual([]);
    expect(runtime.snapshot().queue).toEqual([]);
  });

  it("stops the running turn for a queued row picked with Send now, then runs it, without steering", async () => {
    const { value, turns, steered } = hooks();
    const runtime = ensureRuntime(deepseekSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("earlier"), mode: "queue" });
    runtime.dispatch({ type: "send", message: message("later"), mode: "queue" });
    const receipt = runtime.dispatch({ type: "queue.sendNow", id: "later" });
    await Promise.resolve();
    expect(receipt).toMatchObject({ accepted: true });
    expect(steered).toEqual([]);
    await vi.waitFor(() => expect(turns.map((t) => t.request.id)).toEqual(["first", "later"]));
    // The rest of the queue is not held: it goes on after the picked row.
    expect(runtime.snapshot()).toMatchObject({ heldIds: [], queuePaused: false });
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["earlier"]);
  });

  it("kills DeepSeek once its cancel has gone out, also when the turn settles first", async () => {
    let releaseCancel!: () => void;
    const cancelTurn = vi.fn(
      () => new Promise<void>((resolve) => {
        releaseCancel = resolve;
      }),
    );
    const killTurn = vi.fn(async () => undefined);
    const { value, turns } = hooks({ cancelTurn, killTurn });
    const runtime = ensureRuntime(deepseekSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("queued"), mode: "queue" });
    runtime.dispatch({ type: "stop" });
    // DeepSeek's adapter ends the turn locally as soon as cancel is sent.
    turns[0].finish({ status: "interrupted" });
    await vi.waitFor(() => expect(cancelTurn).toHaveBeenCalledOnce());
    expect(killTurn).not.toHaveBeenCalled();
    expect(runtime.snapshot().phase).toBe("stopping");
    releaseCancel();
    await vi.waitFor(() => expect(killTurn).toHaveBeenCalledOnce());
    expect(runtime.snapshot()).toMatchObject({
      phase: "idle",
      lastEnding: { status: "stopped" },
    });
    // Stop holds what was queued; nothing starts by itself.
    expect(turns).toHaveLength(1);
    expect(runtime.snapshot().heldIds).toEqual(["queued"]);
  });

  it("restores a cut-off DeepSeek turn as interrupted with the queue held", () => {
    const session = deepseekSession();
    saveRuntimeState({
      sessionId: session.id,
      phase: "running",
      turn: { seq: 1, request: message("cut"), startedAt: 1 },
      queue: [message("queued")],
      queuePaused: false,
    });
    const { value } = hooks();
    const snapshot = ensureRuntime(session, () => value).snapshot();
    expect(snapshot.phase).toBe("interrupted");
    expect(snapshot.lastEnding).toEqual({
      status: "interrupted",
      at: expect.any(Number),
      reason: "app-quit",
    });
    expect(snapshot.queuePaused).toBe(true);
    expect(snapshot.heldIds).toEqual(["queued"]);
  });

  it("takes the queue the window kept for a DeepSeek chat and sends it in order", async () => {
    const { value, turns } = hooks();
    const session = deepseekSession({
      queuedMessages: [message("a"), message("b")],
      queueStatus: "active",
    });
    const runtime = adoptWindowQueue(session, () => value);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0].request.id).toBe("a");
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["b"]);
  });

  it("hands a moved queue over in either direction, including to the older path", () => {
    const { value } = hooks();
    const session = deepseekSession();
    const runtime = ensureRuntime(session, () => value);
    expect(owningRuntime(session.id, true)).toBe(runtime);
    expect(owningRuntime(session.id, false)).toBeUndefined();
    runtime.dispatch({ type: "send", message: message("a") });
    expect(BUSY_PHASES.has(runtime.snapshot().phase)).toBe(true);
    expect(owningRuntime(session.id, false)).toBe(runtime);

    // DeepSeek -> Pi (older path): the old turn's queue replaces the chat's.
    const outgoing = usesSessionRuntime({ harness: "deepseek" }, false);
    expect(outgoing).toBe(true);
    const toOlder: Session = {
      ...newSession("pi", "/project"),
      busy: true,
      queuedMessages: [message("q1")],
      sendingQueuedMessageId: "s",
      turnReady: true,
    };
    const chosen = takeOverMovedQueue(toOlder, [message("s"), message("q1")], outgoing);
    expect(chosen).toMatchObject({ busy: false, turnReady: false, queueStatus: "paused" });
    expect(chosen.queuedMessages?.map((m) => m.id)).toEqual(["s", "q1"]);

    // Pi -> DeepSeek (incoming from the older path): the new chat's queue comes first.
    const toDeepSeek: Session = deepseekSession({
      busy: true,
      queuedMessages: [message("new-1"), message("q1")],
    });
    const incoming = takeOverMovedQueue(toDeepSeek, [message("s"), message("q1")], false);
    expect(incoming.busy).toBe(true);
    expect(incoming.queuedMessages?.map((m) => m.id)).toEqual(["new-1", "s", "q1"]);
  });
});
