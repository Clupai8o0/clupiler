// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHarness, type HarnessAdapter } from "../../../integrations/harness/core/registry";
import { newSession, type QueuedMessage, type Session } from "../model/session";
import {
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
import { BUSY_PHASES, TurnNotReadyError, type PortTurnResult, type TurnSink } from "./runtimeTypes";

// Pi as the app registers it: it takes a message mid-turn and compacts itself.
const piAdapter: HarnessAdapter = {
  id: "pi",
  live: true,
  async sendTurn() {},
  async steerTurn() {},
  async cancelTurn() {},
  respondApproval() {},
  async stopSession() {},
  async forgetSession() {},
  bindSession() {},
  async compactContext() {},
};
registerHarness(piAdapter);

const message = (id: string, text = id): QueuedMessage => ({ id, text, attachments: [] });
const piSession = (extra: Partial<Session> = {}): Session => ({
  ...newSession("pi", "/project"),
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

describe("Pi runtime glue", () => {
  it("hands its runtime abilities and its real name to the runtime", () => {
    expect(runtimeAbilities("pi")).toEqual({ steer: true, stop: "kill", limitFromError: true });
    expect(runtimeAbilities("codex")).toBeUndefined();
    expect(runtimeAbilities("claude")).toBeUndefined();
    const { value } = hooks();
    const runtime = ensureRuntime(piSession(), () => value);
    expect(usesSessionRuntime({ harness: "pi" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "pi" }, true)).toBe(false);
    expect(runtime.snapshot().phase).toBe("idle");
  });

  it("keeps Claude's job tooling off and Pi's own compaction on", async () => {
    const compactTurn = vi.fn(async () => ({ status: "completed" as const }));
    const watchSession = vi.fn(() => () => undefined);
    const stopJob = vi.fn(async () => undefined);
    const { value } = hooks({ compactTurn, watchSession, stopJob });
    const runtime = ensureRuntime(piSession(), () => value);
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
      const runtime = ensureRuntime(piSession(), () => value);
      runtime.dispatch({ type: "send", message: message("ok") });
      turns[0].sink.accepted();
      turns[0].finish({ status: "completed" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("idle"));
      expect(runtime.snapshot().lastEnding?.status).toBe("completed");
    }
    // Failed start: never accepted.
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(piSession(), () => value);
      runtime.dispatch({ type: "send", message: message("start") });
      turns[0].finish({ status: "failed", error: "no binary" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtime.snapshot().failure).toMatchObject({
        kind: "start",
        message: "Pi couldn't start: no binary",
      });
    }
    // Crash after acceptance.
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(piSession(), () => value);
      runtime.dispatch({ type: "send", message: message("crash") });
      turns[0].sink.accepted();
      turns[0].sink.event({ type: "session.error", message: "child died" });
      turns[0].finish({ status: "failed", error: "child died" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtime.snapshot().failure).toMatchObject({
        kind: "crash",
        message: "Pi stopped unexpectedly: child died",
      });
    }
    // Usage limit reported as a plain error (Pi emits no usage.limited).
    {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(piSession(), () => value);
      runtime.dispatch({ type: "send", message: message("limit") });
      turns[0].sink.accepted();
      turns[0].sink.event({ type: "session.error", message: "Usage limit reached" });
      turns[0].finish({ status: "failed", error: "Usage limit reached" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtime.snapshot().failure).toMatchObject({
        kind: "limit",
        message: "Pi hit its usage limit.",
      });
      expect(runtimeNotice(runtime.snapshot())?.text).toContain("Pi");
    }
  });

  it("steers a follow-up once even when the agent gives no acknowledgement", async () => {
    const { value, turns, steered } = hooks();
    const runtime = ensureRuntime(piSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("follow"), mode: "steer" });
    await vi.waitFor(() => expect(steered.map((m) => m.id)).toEqual(["follow"]));
    await vi.waitFor(() => expect(runtime.snapshot().steeringIds).toEqual([]));
    expect(runtime.snapshot().queue).toEqual([]);
    turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("idle"));
    expect(turns.map((t) => t.request.id)).toEqual(["first"]);
  });

  it("sends a missed steer as the next turn exactly once", async () => {
    const { value, turns } = hooks({
      steerTurn: async () => {
        throw new TurnNotReadyError("ended");
      },
    });
    const runtime = ensureRuntime(piSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("follow"), mode: "steer" });
    await vi.waitFor(() => expect(runtime.snapshot().steeringIds).toEqual([]));
    turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(turns.map((t) => t.request.id)).toEqual(["first", "follow"]));
    expect(runtime.snapshot().queue).toEqual([]);
  });

  it("still kills when the turn settles before cancel answers", async () => {
    let releaseCancel!: () => void;
    const cancelTurn = vi.fn(
      () => new Promise<void>((resolve) => {
        releaseCancel = resolve;
      }),
    );
    const killTurn = vi.fn(async () => undefined);
    const { value, turns } = hooks({ cancelTurn, killTurn });
    const runtime = ensureRuntime(piSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "stop" });
    // Pi's own turn promise settles as soon as its cancel is requested.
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
  });

  it("sends a queued follow-up when the turn ends", async () => {
    const { value, turns } = hooks();
    const runtime = ensureRuntime(piSession(), () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("later"), mode: "queue" });
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["later"]);
    turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(turns.map((t) => t.request.id)).toEqual(["first", "later"]));
    expect(runtime.snapshot().queue).toEqual([]);
  });

  it("restores a cut-off Pi turn as interrupted with the queue held", () => {
    const session = piSession();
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
});
