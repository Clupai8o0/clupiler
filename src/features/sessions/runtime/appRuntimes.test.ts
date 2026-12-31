// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyHarnessEvents } from "../../../integrations/harness/core/apply";
import { canSteerHarness } from "../../../integrations/harness/core/registry";
import { acquireHarnessBridge, configureChildBackend, killChild, spawnChild } from "../../../integrations/harness/core/child";
import { buildFreshHandoffBrief, carriedFollowUps, handoffOffer, handoffStillValid } from "../model/freshHandoff";
import { userPaused } from "../model/queueHolds";
import { STOP_KILL_AFTER_MS } from "./runtimeTypes";
import type { AgentJob, QueuedMessage, Session } from "../model/session";
import { newSession } from "../model/session";
import {
  KILL_WAIT_MS,
  adoptWindowQueue,
  directTurnRunning,
  disposeRuntime,
  ensureRuntime,
  loadRuntimeState,
  owningRuntime,
  projectRuntime,
  resetRuntimes,
  retryOptions,
  runtimeAbilities,
  runtimeFor,
  runtimeIdle,
  runtimeNotice,
  saveRuntimeState,
  monoQueueGoesOn,
  takeOverMovedQueue,
  usesSessionRuntime,
  windowTookOver,
  type AppTurnHooks,
} from "./appRuntimes";
import type {
  PortSessionHandler,
  PortTurnResult,
  RuntimeSnapshot,
  TurnSink,
} from "./runtimeTypes";

const message = (id: string, text = id): QueuedMessage => ({
  id,
  text,
  attachments: [],
});

function codexSession(extra: Partial<Session> = {}): Session {
  return { ...newSession("codex", "/project"), ...extra };
}

function claudeSession(extra: Partial<Session> = {}): Session {
  return { ...newSession("claude", "/project"), ...extra };
}

function hooks(overrides: Partial<AppTurnHooks> = {}) {
  const turns: {
    request: QueuedMessage;
    sink: TurnSink;
    finish: (result: PortTurnResult) => void;
  }[] = [];
  const changed: RuntimeSnapshot[] = [];
  const value: AppTurnHooks = {
    startTurn: (_id, request, sink) =>
      new Promise((resolve) => {
        turns.push({ request, sink, finish: resolve });
      }),
    steerTurn: async () => undefined,
    cancelTurn: async () => {
      turns.at(-1)?.finish({ status: "interrupted" });
    },
    killTurn: async () => undefined,
    respondApproval: () => undefined,
    respondQuestion: () => undefined,
    changed: (_id, snapshot) => {
      changed.push(snapshot);
    },
    ...overrides,
  };
  return { value, turns, changed };
}

beforeEach(() => {
  localStorage.clear();
  resetRuntimes();
});
afterEach(() => {
  resetRuntimes();
});

describe("usesSessionRuntime", () => {
  it("covers local Codex, Claude and Cursor chats", () => {
    expect(usesSessionRuntime({ harness: "codex" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "codex" }, true)).toBe(false);
    expect(usesSessionRuntime({ harness: "claude" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "claude" }, true)).toBe(false);
    expect(usesSessionRuntime({ harness: "cursor" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "cursor" }, true)).toBe(false);
    expect(usesSessionRuntime({ harness: "grok" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "grok" }, true)).toBe(false);
    expect(usesSessionRuntime({ harness: "antigravity" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "antigravity" }, true)).toBe(false);
    expect(usesSessionRuntime({ harness: "opencode" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "opencode" }, true)).toBe(false);
  });

  it("runs fx, Hermes and DeepSeek chats on the runtime, and leaves their remote chats alone", () => {
    for (const harness of ["fx", "hermes", "deepseek"] as const) {
      expect(usesSessionRuntime({ harness }, false)).toBe(true);
      expect(usesSessionRuntime({ harness }, true)).toBe(false);
    }
  });

  it("runs every added agent's local chats on the runtime, whatever its id", () => {
    for (const harness of ["acp-generic", "acp-paper", "acp-kimi-code-2"] as const) {
      expect(usesSessionRuntime({ harness }, false)).toBe(true);
      expect(usesSessionRuntime({ harness }, true)).toBe(false);
    }
    // Not an added agent's id, so not on the runtime.
    expect(usesSessionRuntime({ harness: "acp-" as Session["harness"] }, false)).toBe(false);
  });

  it("runs Devin chats on the runtime, and leaves its remote chats alone", () => {
    expect(usesSessionRuntime({ harness: "devin" }, false)).toBe(true);
    expect(usesSessionRuntime({ harness: "devin" }, true)).toBe(false);
  });

  it("runs Pi and omp chats on the runtime, and leaves their remote chats alone", () => {
    for (const harness of ["pi", "omp"] as const) {
      expect(usesSessionRuntime({ harness }, false)).toBe(true);
      expect(usesSessionRuntime({ harness }, true)).toBe(false);
      expect(runtimeAbilities(harness)).toEqual({
        steer: canSteerHarness(harness),
        stop: "kill",
        limitFromError: true,
      });
    }
  });
});

describe("runtimeAbilities", () => {
  it("keeps Codex and Claude on the runtime's own defaults", () => {
    expect(runtimeAbilities("codex")).toBeUndefined();
    expect(runtimeAbilities("claude")).toBeUndefined();
  });

  it("has a moved agent killed on Stop, and steered only if it can be", () => {
    expect(runtimeAbilities("cursor")).toEqual({
      steer: canSteerHarness("cursor"),
      stop: "kill",
      limitFromError: true,
    });
  });
});

describe("a Cursor chat on the runtime", () => {
  function cursorSession(extra: Partial<Session> = {}): Session {
    return { ...newSession("cursor", "/project"), ...extra };
  }

  it("is killed as soon as Stop's cancel is done, with no wait for the turn", async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn(async () => undefined);
      // Cursor's cancel settles at once and its turn promise is left open.
      const { value, turns } = hooks({ cancelTurn: async () => {}, killTurn: kill });
      const runtime = ensureRuntime(cursorSession(), () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      // No timer runs: the kill must not sit behind the 1.5 s fallback.
      await vi.advanceTimersByTimeAsync(0);
      expect(kill).toHaveBeenCalledOnce();
      expect(runtime.snapshot().phase).toBe("idle");
      expect(runtime.snapshot().lastEnding?.status).toBe("stopped");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the stopped turn's checkpoint wait for the kill", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      let killed: Promise<void> | undefined;
      let finishKill!: () => void;
      const { value, turns } = hooks({
        cancelTurn: async (_id, gate) => {
          killed = gate;
          void gate?.then(() => order.push("checkpoint may be taken"));
          order.push("interrupt sent");
        },
        killTurn: () =>
          new Promise<void>((resolve) => {
            order.push("kill asked");
            finishKill = () => {
              order.push("kill sent");
              resolve();
            };
          }),
      });
      const runtime = ensureRuntime(cursorSession(), () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      await vi.advanceTimersByTimeAsync(0);
      expect(killed).toBeInstanceOf(Promise);
      // Idle at once; the checkpoint still waits for the kill.
      expect(runtime.snapshot().phase).toBe("idle");
      expect(order).toEqual(["interrupt sent", "kill asked"]);
      finishKill();
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(["interrupt sent", "kill asked", "kill sent", "checkpoint may be taken"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never holds the checkpoint for ever when the kill does not come", async () => {
    vi.useFakeTimers();
    try {
      let released = false;
      const { value, turns } = hooks({
        // The interrupt never answers, and the kill hook hangs.
        cancelTurn: (_id, gate) => {
          void gate?.then(() => {
            released = true;
          });
          return new Promise<void>(() => {});
        },
        killTurn: () => new Promise<void>(() => {}),
      });
      const runtime = ensureRuntime(cursorSession(), () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      await vi.advanceTimersByTimeAsync(KILL_WAIT_MS - 1);
      expect(released).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(released).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives Codex and Claude no kill to wait for", async () => {
    for (const session of [codexSession(), claudeSession()]) {
      const cancelTurn = vi.fn(async () => undefined);
      const { value, turns } = hooks({ cancelTurn });
      const runtime = ensureRuntime(session, () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      expect(cancelTurn).toHaveBeenCalledExactlyOnceWith(session.id);
      turns[0].finish({ status: "interrupted" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("idle"));
    }
  });

  it("leaves a Codex chat waiting for its turn to end before any kill", async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn(async () => undefined);
      const { value, turns } = hooks({ cancelTurn: async () => {}, killTurn: kill });
      const runtime = ensureRuntime(codexSession(), () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      await vi.advanceTimersByTimeAsync(STOP_KILL_AFTER_MS - 1);
      expect(kill).not.toHaveBeenCalled();
      expect(runtime.snapshot().phase).toBe("stopping");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names Cursor, not Codex, when its turn fails", async () => {
    const { value, turns } = hooks();
    const runtime = ensureRuntime(cursorSession(), () => value);
    runtime.dispatch({ type: "send", message: message("x") });
    turns[0].finish({ status: "failed", error: "no binary" });
    await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
    const text = runtimeNotice(runtime.snapshot())?.text ?? "";
    expect(text).toContain("Cursor");
    expect(text).not.toContain("Codex");
  });

  it("reads a plain usage-limit error as a limit for Cursor only", async () => {
    const failed = async (session: Session) => {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(session, () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].sink.accepted();
      turns[0].sink.event({ type: "session.error", message: "Usage limit reached" });
      turns[0].finish({ status: "failed", error: "Usage limit reached" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      return runtime.snapshot().failure?.kind;
    };
    expect(await failed(cursorSession())).toBe("limit");
    // Codex and Claude send `usage.limited`; theirs stays as it was.
    expect(await failed(codexSession())).toBe("crash");
    expect(await failed(claudeSession())).toBe("crash");
  });

  it("still names Claude and Codex when theirs fail", async () => {
    for (const [session, name] of [[claudeSession(), "Claude"], [codexSession(), "Codex"]] as const) {
      const { value, turns } = hooks();
      const runtime = ensureRuntime(session, () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      turns[0].finish({ status: "failed", error: "no binary" });
      await vi.waitFor(() => expect(runtime.snapshot().phase).toBe("failed"));
      expect(runtimeNotice(runtime.snapshot())?.text).toContain(name);
    }
  });
});

describe("saved state", () => {
  it("round-trips and drops live file paths", () => {
    saveRuntimeState({
      sessionId: "s1",
      phase: "running",
      queue: [
        {
          ...message("q1"),
          attachments: [
            { name: "a.png", path: "/tmp/a.png", copyFromPath: "/src/a.png" } as never,
          ],
        },
      ],
      queuePaused: false,
    });
    const loaded = loadRuntimeState("s1");
    expect(loaded?.phase).toBe("running");
    expect(loaded?.queue[0].attachments[0]).not.toHaveProperty("copyFromPath");
  });

  it("ignores state saved for another session or broken JSON", () => {
    localStorage.setItem(
      "monocode.sessionRuntime.v1:s2",
      JSON.stringify({ sessionId: "other", queue: [] }),
    );
    expect(loadRuntimeState("s2")).toBeUndefined();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    localStorage.setItem("monocode.sessionRuntime.v1:s3", "{");
    expect(loadRuntimeState("s3")).toBeUndefined();
    spy.mockRestore();
  });
});

describe("ensureRuntime", () => {
  it("restores a turn cut off by a quit as interrupted, queue paused, and draws it", () => {
    const session = codexSession();
    saveRuntimeState({
      sessionId: session.id,
      phase: "running",
      turn: { seq: 1, request: message("t1"), startedAt: 1 },
      queue: [message("q1")],
      queuePaused: false,
    });
    const { value, changed } = hooks();
    const runtime = ensureRuntime(session, () => value);
    const snapshot = runtime.snapshot();
    expect(snapshot.phase).toBe("interrupted");
    expect(snapshot.queuePaused).toBe(true);
    expect(snapshot.queue.map((m) => m.id)).toEqual(["q1"]);
    // The restored state is drawn once without waiting for a change.
    expect(changed.at(-1)).toBe(snapshot);
    expect(ensureRuntime(session, () => value)).toBe(runtime);
  });

  it("adopts the session store's queue when nothing was saved", () => {
    const session = codexSession({
      queuedMessages: [message("a"), message("b")],
      queueStatus: "paused",
    });
    const { value } = hooks();
    const snapshot = ensureRuntime(session, () => value).snapshot();
    expect(snapshot.queue.map((m) => m.id)).toEqual(["a", "b"]);
    expect(snapshot.queuePaused).toBe(true);
  });

  it("sends a queue an account move paused once each, after its continue", async () => {
    const session = codexSession({
      queuedMessages: [message("a"), message("b")],
      queueStatus: "paused",
    });
    const { value, turns } = hooks();
    const moved = { ...value, queuePausedByMove: () => true };
    const runtime = ensureRuntime(session, () => moved);
    expect(turns).toHaveLength(0);
    runtime.dispatch({ type: "queue.release", owner: "failure" });
    for (const at of [0, 1]) {
      await vi.waitFor(() => expect(turns).toHaveLength(at + 1));
      turns[at].sink.accepted();
      turns[at].finish({ status: "completed" });
    }
    await Promise.resolve();
    expect(turns.map((turn) => turn.request.id)).toEqual(["a", "b"]);
  });

  it("keeps a queue the user paused when a continue releases the limit's hold", () => {
    const session = codexSession({ queuedMessages: [message("a")], queueStatus: "paused" });
    const { value, turns } = hooks();
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "queue.release", owner: "failure" });
    runtime.dispatch({ type: "queue.release", owner: "stop" });
    expect(turns).toHaveLength(0);
    expect(runtime.snapshot().queuePaused).toBe(true);
  });

  it("saves every change so a reopen sees it", async () => {
    const session = codexSession();
    const { value, turns } = hooks();
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "send", message: message("first") });
    runtime.dispatch({ type: "send", message: message("later"), mode: "queue" });
    expect(loadRuntimeState(session.id)?.queue.map((m) => m.id)).toEqual(["later"]);
    expect(BUSY.has(loadRuntimeState(session.id)!.phase)).toBe(true);
    turns[0].sink.accepted();
    turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[1].request.id).toBe("later");
  });

  it("disposeRuntime forgets the saved state when asked", async () => {
    const session = codexSession();
    const { value } = hooks();
    ensureRuntime(session, () => value).dispatch({
      type: "send",
      message: message("x"),
    });
    expect(loadRuntimeState(session.id)).toBeDefined();
    await disposeRuntime(session.id, true);
    expect(runtimeFor(session.id)).toBeUndefined();
    expect(loadRuntimeState(session.id)).toBeUndefined();
  });
});

const BUSY = new Set(["starting", "running", "stopping"]);

describe("runtimeIdle", () => {
  it.each([true, false])("blocks a long handoff until the stop is confirmed (success: %s)", async (success) => {
    vi.useFakeTimers();
    try {
      let session = codexSession({
        blocks: [{ id: "u", role: "user", text: "keep going" }],
        context: { used: 200_000 },
      });
      let finish!: () => void;
      const { value } = hooks({
        cancelTurn: async () => {},
        killTurn: () => new Promise<void>((resolve, reject) => {
          finish = () => success ? resolve() : reject(new Error("unconfirmed"));
        }),
        changed: (_, snapshot) => { session = projectRuntime(session, snapshot); },
      });
      const runtime = ensureRuntime(session, () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      runtime.dispatch({ type: "stop" });
      await vi.advanceTimersByTimeAsync(STOP_KILL_AFTER_MS);
      expect(session.busy).toBe(false);
      expect(handoffOffer(session)).toBeNull();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      if (success) {
        expect(handoffOffer(session)?.reason).toBe("long");
      } else {
        expect(handoffOffer(session)).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the stopped child's exit even after the kill is acknowledged", async () => {
    vi.useFakeTimers();
    let exit!: (payload: { sessionId: string; pid: number; code: null; treeExited: boolean }) => void;
    configureChildBackend({
      invoke: async <T>() => 42 as T,
      listen: async <T>(name: string, handler: (event: { payload: T }) => void) => {
        if (name === "harness-exit") exit = (payload) => handler({ payload: payload as T });
        return () => {};
      },
    });
    const release = await acquireHarnessBridge();
    try {
      const session = codexSession();
      const { value } = hooks({ cancelTurn: async () => {}, killTurn: killChild });
      const runtime = ensureRuntime(session, () => value);
      runtime.dispatch({ type: "send", message: message("x") });
      await spawnChild(session.id, "fake", [], "/repo");
      runtime.dispatch({ type: "stop" });
      await vi.advanceTimersByTimeAsync(STOP_KILL_AFTER_MS);
      await runtimeIdle(runtime);
      const done = vi.fn();
      const stopped = runtime.stopped().then(done);
      exit({ sessionId: session.id, pid: 41, code: null, treeExited: true });
      await vi.advanceTimersByTimeAsync(1000);
      expect(done).not.toHaveBeenCalled();
      exit({ sessionId: session.id, pid: 42, code: null, treeExited: true });
      await stopped;
      expect(done).toHaveBeenCalledOnce();
    } finally {
      release();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it("resolves once a stopped turn settles", async () => {
    const session = codexSession();
    const { value, turns } = hooks();
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "send", message: message("x") });
    turns[0].sink.accepted();
    let idle = false;
    void runtimeIdle(runtime).then(() => {
      idle = true;
    });
    expect(idle).toBe(false);
    runtime.dispatch({ type: "stop" });
    await vi.waitFor(() => expect(idle).toBe(true));
    expect(runtime.snapshot().lastEnding?.status).toBe("stopped");
  });

  it("resolves when the runtime is dropped by an earlier listener of the same change", async () => {
    const session = codexSession();
    const h = hooks({
      changed: (id, snapshot) => {
        if (snapshot.phase === "idle" && snapshot.lastEnding) void disposeRuntime(id, true);
      },
    });
    const runtime = ensureRuntime(session, () => h.value);
    runtime.dispatch({ type: "send", message: message("x") });
    h.turns[0].sink.accepted();
    let idle = false;
    void runtimeIdle(runtime).then(() => {
      idle = true;
    });
    h.turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(idle).toBe(true));
    expect(runtimeFor(session.id)).toBeUndefined();
  });
});

describe("projectRuntime", () => {
  it.each([false, true])("keeps the first limit handoff valid when it takes the queue hold (queued: %s)", async (queued) => {
    let session = codexSession({
      blocks: [{ id: "u", role: "user", text: "keep going" }],
    });
    const { value, turns } = hooks({
      changed: (_, snapshot) => { session = projectRuntime(session, snapshot); },
    });
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "send", message: message("keep going") });
    turns[0].sink.accepted();
    if (queued) {
      runtime.dispatch({ type: "send", mode: "queue", message: message("then add tests") });
      runtime.dispatch({ type: "send", mode: "queue", message: message("update the docs") });
    }
    // Codex reports the error before the turn finishes checkpointing.
    const error = { type: "session.error", message: "Usage limit reached" } as const;
    const limit = { type: "usage.limited" } as const;
    for (const event of [error, limit]) {
      turns[0].sink.event(event);
      session = applyHarnessEvents(session, [event]);
    }
    // Auto consumes the first offer, so it must wait for the runtime too.
    expect(session.usageLimit).toBeDefined();
    expect(handoffOffer(session)).toBeNull();
    turns[0].finish({ status: "failed", error: error.message });
    await runtimeIdle(runtime);

    const initial = session;
    const offer = { reason: "limit" } as const;
    expect(handoffOffer(initial)).toEqual(offer);
    runtime.dispatch({ type: "queue.hold", owner: "handoff", key: "new" });
    expect(handoffStillValid(initial, session, offer)).toBe(true);
    const { holds } = runtime.snapshot();
    const followUps = carriedFollowUps(session, userPaused(holds), holds);
    const brief = buildFreshHandoffBrief({ session, offer, followUps });
    expect(brief).toContain("You are continuing work");
    if (queued) {
      expect(brief).toMatch(/then add tests[\s\S]*update the docs/);
    }
    expect(turns).toHaveLength(1);
  });

  it("writes busy, queue and sending onto the session, and keeps identity when unchanged", () => {
    const session = codexSession();
    const { value, turns } = hooks();
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "send", message: message("x") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("y"), mode: "queue" });
    const projected = projectRuntime(session, runtime.snapshot());
    expect(projected.busy).toBe(true);
    expect(projected.turnReady).toBe(true);
    expect(projected.queuedMessages?.map((m) => m.id)).toEqual(["y"]);
    expect(projected.queueStatus).toBe("active");
    expect(projectRuntime(projected, runtime.snapshot())).toBe(projected);
  });

  it("marks a follow-up sent straight into the turn, which has no row", () => {
    const session = codexSession();
    const { value, turns } = hooks();
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "send", message: message("x") });
    turns[0].sink.accepted();
    // A Mono shows this one as a bubble and marks it pending by this id.
    const snapshot = { ...runtime.snapshot(), steeringIds: ["m1"] };
    expect(projectRuntime(session, snapshot).sendingQueuedMessageId).toBe("m1");
  });

  it("marks the row being sent, not the Operator's guidance given before it", () => {
    const session = codexSession();
    const { value, turns } = hooks();
    const runtime = ensureRuntime(session, () => value);
    runtime.dispatch({ type: "send", message: message("x") });
    turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("y"), mode: "queue" });
    const snapshot = { ...runtime.snapshot(), steeringIds: ["g", "y"] };
    expect(projectRuntime(session, snapshot).sendingQueuedMessageId).toBe("y");
  });

  it("projects background jobs and provider-turn busy onto a Claude session", () => {
    let watcher: PortSessionHandler | undefined;
    const stopJob = vi.fn(async () => undefined);
    const session = claudeSession();
    const h = hooks({
      watchSession: (_id, handler) => {
        watcher = handler;
        return () => {
          watcher = undefined;
        };
      },
      stopJob,
    });
    const runtime = ensureRuntime(session, () => h.value);
    expect(watcher).toBeDefined();

    const sampleJob: AgentJob = {
      id: "task-1",
      description: "sleep 240",
      kind: "shell",
      startedAt: 500,
    };
    watcher!.jobs([sampleJob]);
    const withJob = projectRuntime(session, runtime.snapshot());
    expect(withJob.busy).toBe(false);
    expect(withJob.jobs).toEqual([sampleJob]);
    expect(projectRuntime(withJob, runtime.snapshot())).toBe(withJob);

    expect(runtime.dispatch({ type: "job.stop", id: "task-1" }).accepted).toBe(true);
    expect(stopJob).toHaveBeenCalledWith(session.id, "task-1");

    watcher!.turnStarted("job");
    const duringProviderTurn = projectRuntime(withJob, runtime.snapshot());
    expect(duringProviderTurn.busy).toBe(true);
    expect(duringProviderTurn.turnReady).toBe(true);
    expect(duringProviderTurn.jobs).toEqual([sampleJob]);

    watcher!.turnEnded({ status: "failed", error: "connection reset" });
    const afterFailure = projectRuntime(duringProviderTurn, runtime.snapshot());
    expect(afterFailure.busy).toBe(false);
    expect(afterFailure.turnReady).toBe(false);
    expect(runtimeNotice(runtime.snapshot())).toEqual({
      text: "Claude stopped unexpectedly: connection reset",
      retry: false,
    });

    watcher!.jobs([]);
    const cleared = projectRuntime(afterFailure, runtime.snapshot());
    expect(cleared.jobs).toBeUndefined();
  });
});

describe("runtimeNotice", () => {
  it("offers Retry for sent-turn failures only", () => {
    const base: RuntimeSnapshot = {
      sessionId: "s",
      revision: 1,
      phase: "idle",
      queue: [],
      heldIds: [],
      queuePaused: false,
      pendingSteers: [],
      steeringIds: [],
      requests: [],
      jobs: [],
      log: [],
    };
    expect(runtimeNotice(base)).toBeUndefined();
    expect(
      runtimeNotice({
        ...base,
        phase: "failed",
        failure: {
          kind: "limit",
          message: "Codex hit its usage limit.",
          request: message("r"),
        },
      }),
    ).toEqual({ text: "Codex hit its usage limit.", retry: true });
    expect(
      runtimeNotice({
        ...base,
        phase: "failed",
        turn: {
          seq: 1,
          origin: "job",
          request: { id: "provider:1", text: "", attachments: [] },
          startedAt: 1,
          acceptedAt: 1,
        },
        failure: {
          kind: "crash",
          message: "Claude stopped unexpectedly: boom",
          request: { id: "provider:1", text: "", attachments: [] },
        },
      }),
    ).toEqual({ text: "Claude stopped unexpectedly: boom", retry: false });
  });
});

describe("owningRuntime", () => {
  it("keeps a moved chat's runtime only while its own turn runs", async () => {
    const h = hooks();
    const session = codexSession();
    const runtime = ensureRuntime(session, () => h.value);
    expect(owningRuntime(session.id, true)).toBe(runtime);
    expect(owningRuntime(session.id, false)).toBeUndefined();
    runtime.dispatch({
      type: "send",
      message: message("a"),
    });
    expect(owningRuntime(session.id, false)).toBe(runtime);
    h.turns[0].finish({ status: "completed" });
    await runtimeIdle(runtime);
    expect(owningRuntime(session.id, false)).toBeUndefined();
    expect(owningRuntime("missing", true)).toBeUndefined();
  });
});

describe("a turn the window started itself", () => {
  // The first turn after a switch of agent starts before the chat has a
  // runtime. A runtime made while it runs would start a second turn over it.
  it("is a busy chat with no runtime, or one whose follow-up is still on its way", () => {
    const session = claudeSession({ busy: true });
    expect(directTurnRunning(session)).toBe(true);
    expect(directTurnRunning({ ...session, busy: false })).toBe(false);
    expect(
      directTurnRunning({ ...session, busy: false, sendingQueuedMessageId: "a" }),
    ).toBe(true);
    ensureRuntime(session, () => hooks().value);
    expect(directTurnRunning(session)).toBe(false);
  });

  it("hands its follow-ups to the runtime once: the first is sent, the rest wait", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a"), message("b")],
      queueStatus: "active",
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0].request.id).toBe("a");
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["b"]);
    expect(adoptWindowQueue(session, () => h.value)).toBe(runtime);
    expect(h.turns).toHaveLength(1);
  });

  it("keeps a paused queue paused when the runtime takes it", async () => {
    const h = hooks();
    const session: Session = {
      ...newSession("cursor", "/project"),
      queuedMessages: [message("a")],
      queueStatus: "paused",
    };
    const runtime = adoptWindowQueue(session, () => h.value);
    await Promise.resolve();
    expect(h.turns).toHaveLength(0);
    expect(userPaused(runtime.snapshot().holds)).toBe(true);
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["a"]);
  });

  it("forgets what an earlier runtime saved once the window starts a turn itself", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a")],
      queueStatus: "active",
    });
    // Saved before the switch (a merge-back drops the runtime, not its state).
    saveRuntimeState({ sessionId: session.id, phase: "idle", queue: [], queuePaused: false });
    windowTookOver(session.id);
    expect(loadRuntimeState(session.id)).toBeUndefined();
    const runtime = adoptWindowQueue(session, () => h.value);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0].request.id).toBe("a");
    expect(runtime.snapshot().queue).toEqual([]);
    // A chat with a runtime keeps what it saved.
    saveRuntimeState({ sessionId: session.id, phase: "idle", queue: [], queuePaused: false });
    windowTookOver(session.id);
    expect(loadRuntimeState(session.id)).toBeDefined();
  });

  it("does not send again a row the agent may already have, and sends the rest", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [{ ...message("a"), error: "may have arrived" }, message("b")],
      queueStatus: "active",
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0].request.id).toBe("b");
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["a"]);
    // Correcting the row sends it, as with a steer the runtime refused itself.
    h.turns[0].finish({ status: "completed" });
    await runtimeIdle(runtime);
    runtime.dispatch({ type: "queue.edit", id: "a", text: "fixed" });
    // The editor closing is what lets the queue go on.
    runtime.dispatch({ type: "queue.editing" });
    await vi.waitFor(() => expect(h.turns).toHaveLength(2));
    expect(h.turns[1].request.text).toBe("fixed");
  });

  it("does not take the pause for rows with errors as the user's pause", () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [{ ...message("a"), error: "may have arrived" }],
      queueStatus: "paused",
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    expect(userPaused(runtime.snapshot().holds)).toBe(false);
    expect(runtime.snapshot().holds.map((hold) => hold.key)).toEqual(["refused:a"]);
  });

  it("holds the queue for a usage limit that left it active", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a")],
      queueStatus: "active",
      usageLimit: {},
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    await Promise.resolve();
    expect(h.turns).toHaveLength(0);
    runtime.dispatch({ type: "queue.release", owner: "failure" });
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
  });

  it("does not send a row the user is editing", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a"), message("b")],
      queueStatus: "active",
      editingQueuedMessageId: "b",
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(runtime.snapshot().editingId).toBe("b");
    h.turns[0].finish({ status: "completed" });
    await runtimeIdle(runtime);
    await Promise.resolve();
    expect(h.turns).toHaveLength(1);
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["b"]);
  });

  it("keeps a hold a handoff put on the window's queue", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a")],
      queueStatus: "active",
      queueHolds: [{ owner: "handoff", key: "k", ids: ["a"], seq: 1 }],
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    await Promise.resolve();
    expect(h.turns).toHaveLength(0);
    expect(runtime.snapshot().holds.map((hold) => [hold.owner, hold.key])).toEqual([
      ["handoff", "k"],
    ]);
    runtime.dispatch({ type: "queue.release", owner: "handoff", key: "k" });
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
  });

  it("lets a new message go first when its send made the runtime", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a")],
      queueStatus: "active",
    });
    const runtime = adoptWindowQueue(session, () => h.value, false);
    await Promise.resolve();
    expect(h.turns).toHaveLength(0);
    runtime.dispatch({ type: "send", message: message("new") });
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0].request.id).toBe("new");
    h.turns[0].finish({ status: "completed" });
    await vi.waitFor(() => expect(h.turns).toHaveLength(2));
    expect(h.turns[1].request.id).toBe("a");
  });

  it("keeps a restart's hold when a queue button makes the runtime again", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a"), message("b")],
      queueStatus: "paused",
    });
    // Cut off by a quit and waiting for Continue; a merge back then dropped
    // the runtime and kept what it saved.
    saveRuntimeState({
      sessionId: session.id,
      phase: "interrupted",
      queue: [message("a"), message("b")],
      queuePaused: true,
      holds: [{ owner: "quit", key: "quit", ids: ["a", "b"], seq: 1 }],
      savedAt: Date.now(),
    });
    const runtime = adoptWindowQueue(session, () => h.value);
    runtime.dispatch({ type: "queue.remove", id: "b" });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.turns).toHaveLength(0);
    expect(runtime.snapshot().queue.map((m) => m.id)).toEqual(["a"]);
    expect(runtime.snapshot().queuePaused).toBe(true);
  });

  it("sends on a live queue whose runtime a merge back dropped", async () => {
    const h = hooks();
    const session = claudeSession({
      queuedMessages: [message("a")],
      queueStatus: "active",
    });
    saveRuntimeState({
      sessionId: session.id,
      phase: "idle",
      queue: [message("a")],
      queuePaused: false,
      savedAt: Date.now(),
    });
    adoptWindowQueue(session, () => h.value);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0].request.id).toBe("a");
  });

  it("holds a queue a usage limit paused as the limit's, not as the user's pause", () => {
    const h = hooks();
    const limited = claudeSession({
      queuedMessages: [message("a")],
      queueStatus: "paused",
      usageLimit: {},
    });
    const runtime = adoptWindowQueue(limited, () => h.value);
    expect(userPaused(runtime.snapshot().holds)).toBe(false);
    expect(runtime.snapshot().holds.map((hold) => hold.owner)).toEqual(["failure"]);

    const paused = codexSession({
      queuedMessages: [message("a")],
      queueStatus: "paused",
      usageLimit: { queueWasPaused: true },
    });
    expect(userPaused(adoptWindowQueue(paused, () => h.value).snapshot().holds)).toBe(true);
  });
});

describe("retryOptions", () => {
  it("keeps what to send but drops what the first send used up", () => {
    const onSettled = vi.fn();
    const kept = retryOptions({
      intent: "build" as const,
      planBlockId: "plan-1",
      ciContext: "CI failed",
      draftBlockId: "draft-1",
      resendEdited: true,
      onResendRejected: vi.fn(),
      queuedMessageId: "queued-1",
      onSettled,
    });
    expect(kept).toMatchObject({
      intent: "build",
      planBlockId: "plan-1",
      ciContext: "CI failed",
      resendEdited: true,
    });
    expect(kept.onResendRejected).toBeTypeOf("function");
    expect(kept.draftBlockId).toBeUndefined();
    expect(kept.queuedMessageId).toBeUndefined();
    expect(kept.onSettled).toBeUndefined();
  });

  it("does not let a retried continue free the queue its own failure held", () => {
    // The first continue used the limit's release. Its failure is a new one:
    // what it holds waits for the person, like after any failed turn.
    const kept = retryOptions({ continuation: true, resumeFromLimit: true, planBlockId: "p" });
    expect(kept.resumeFromLimit).toBeUndefined();
    expect(kept).toMatchObject({ continuation: true, planBlockId: "p" });
  });

  it("sends an edit as a new message once the provider dropped the turn it replaced", () => {
    const kept = retryOptions({ resendEdited: true, onResendRejected: vi.fn(), planBlockId: "p" }, true);
    expect(kept.resendEdited).toBeUndefined();
    expect(kept.onResendRejected).toBeUndefined();
    expect(kept.planBlockId).toBe("p");
  });
});

describe("monoQueueGoesOn", () => {
  const hold = (owner: "user" | "stop" | "failure" | "quit" | "handoff" | "continue", key: string = owner) =>
    ({ owner, key, ids: ["q1"], seq: 1 });
  const limit = { kind: "limit" as const };

  it("goes on when nobody held the queue", () => {
    expect(monoQueueGoesOn({ steeringIds: [], holds: [] })).toBe(true);
  });

  it("goes on past the hold of a usage limit, which the move to another agent answers", () => {
    expect(monoQueueGoesOn({ steeringIds: [], holds: [hold("failure")], failure: limit })).toBe(true);
  });

  it("waits for the user after a failure that was no limit, a Stop, a pause or a quit", () => {
    expect(monoQueueGoesOn({ steeringIds: [], holds: [hold("failure")], failure: { kind: "crash" } })).toBe(false);
    expect(monoQueueGoesOn({ steeringIds: [], holds: [hold("failure")] })).toBe(false);
    for (const owner of ["user", "stop", "quit", "handoff", "continue"] as const)
      expect(monoQueueGoesOn({ steeringIds: [], holds: [hold(owner)], failure: limit })).toBe(false);
  });

  it("waits while a follow-up may have reached the old agent, or was refused by it", () => {
    expect(monoQueueGoesOn({ steeringIds: ["s"], holds: [] })).toBe(false);
    expect(monoQueueGoesOn({ steeringIds: [], holds: [hold("failure", "refused:q1")], failure: limit })).toBe(false);
  });
});

describe("takeOverMovedQueue", () => {
  it("ends the old turn and holds what it left, follow-ups on their way first", () => {
    const session = codexSession({
      busy: true,
      runtimeBusy: true,
      turnReady: true,
      queuedMessages: [message("q1")],
      sendingQueuedMessageId: "s",
    });
    const next = takeOverMovedQueue(session, [message("s"), message("q1")], true);
    expect(next).toMatchObject({ busy: false, turnReady: false, queueStatus: "paused" });
    expect(next.runtimeBusy).toBeUndefined();
    expect(next.sendingQueuedMessageId).toBeUndefined();
    expect(next.queuedMessages?.map((m) => m.id)).toEqual(["s", "q1"]);
  });

  it("lets a Mono's queue go on by itself on the new provider", () => {
    const session = codexSession({ busy: true, runtimeBusy: true, queuedMessages: [message("q1")] });
    const next = takeOverMovedQueue(session, [message("q1")], true, true);
    expect(next).toMatchObject({ busy: false, queueStatus: "active" });
    expect(next.queuedMessages?.map((m) => m.id)).toEqual(["q1"]);
    // Nothing left: there is no queue to send on.
    expect(takeOverMovedQueue(session, [], true, true).queueStatus).toBeUndefined();
  });

  it("clears the old turn's queue when it left nothing", () => {
    const session = codexSession({ busy: true, queuedMessages: [message("sent")], queueStatus: "active" });
    const next = takeOverMovedQueue(session, [], true);
    expect(next.busy).toBe(false);
    expect(next.queuedMessages).toBeUndefined();
    expect(next.queueStatus).toBeUndefined();
  });

  it("adds behind the new provider's queue in its own order and leaves its turn alone", () => {
    const session = codexSession({
      busy: true,
      // q1 is the copy the chat still shows from the old turn.
      queuedMessages: [message("new-1"), message("q1")],
      sendingQueuedMessageId: "new-steer",
    });
    const next = takeOverMovedQueue(session, [message("s"), message("q1")], false);
    expect(next.busy).toBe(true);
    expect(next.sendingQueuedMessageId).toBe("new-steer");
    expect(next.queuedMessages?.map((m) => m.id)).toEqual(["new-1", "s", "q1"]);
    expect(next.queueStatus).toBe("paused");
    expect(takeOverMovedQueue(session, [], false)).toBe(session);
  });

  it("keeps the edit lock on a row that is still queued, so Resume can't send its old text", () => {
    const session = codexSession({
      busy: true,
      queuedMessages: [message("new-1"), message("q1")],
      editingQueuedMessageId: "new-1",
    });
    expect(takeOverMovedQueue(session, [message("q1")], false).editingQueuedMessageId).toBe("new-1");
    const outgoing = codexSession({ busy: true, queuedMessages: [message("gone")], editingQueuedMessageId: "gone" });
    expect(takeOverMovedQueue(outgoing, [message("q1")], true).editingQueuedMessageId).toBeUndefined();
  });
});
