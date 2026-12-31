// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingHarnessSwitch, QueuedMessage, Session } from "../model/session";
import { newSession } from "../model/session";
import {
  ensureRuntime,
  loadRuntimeState,
  resetRuntimes,
  retireRuntime,
  runtimeFor,
  runtimeOutgoing,
  saveRuntimeState,
  type AppTurnHooks,
} from "./appRuntimes";
import { STOP_KILL_AFTER_MS } from "./runtimeTypes";
import type { PortTurnResult, RuntimeSnapshot, SteerGuard, TurnSink } from "./runtimeTypes";

const message = (id: string, text = id): QueuedMessage => ({ id, text, attachments: [] });

const fromCodex = (extra: Partial<PendingHarnessSwitch> = {}): PendingHarnessSwitch => ({
  from: "codex",
  fromModel: "gpt",
  fromSettings: {},
  ...extra,
});

function codexSession(extra: Partial<Session> = {}): Session {
  return { ...newSession("codex", "/project"), ...extra };
}

/** The chat after its user picked Claude: the switch waits for the next send. */
function movedToClaude(session: Session): Session {
  return { ...session, harness: "claude", pendingSwitch: fromCodex() };
}

function hooks(overrides: Partial<AppTurnHooks> = {}) {
  const turns: { request: QueuedMessage; sink: TurnSink; finish: (result: PortTurnResult) => void }[] = [];
  const changed: RuntimeSnapshot[] = [];
  const value: AppTurnHooks = {
    startTurn: (_id, request, sink) =>
      new Promise((resolve) => {
        turns.push({ request, sink, finish: resolve });
      }),
    steerTurn: async () => undefined,
    cancelTurn: async () => undefined,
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

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  localStorage.clear();
  resetRuntimes();
});
afterEach(() => {
  resetRuntimes();
});

describe("runtimeOutgoing", () => {
  it("is false for a chat with no runtime", () => {
    expect(runtimeOutgoing(codexSession())).toBe(false);
    expect(runtimeOutgoing(movedToClaude(codexSession()))).toBe(false);
  });

  it("is false while the chat stays on the agent its runtime was made for", () => {
    const session = codexSession();
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing(session)).toBe(false);
    expect(runtimeOutgoing({ ...session, model: "another-model" })).toBe(false);
  });

  it("is true once the chat moved to another agent", () => {
    const session = codexSession();
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing(movedToClaude(session))).toBe(true);
  });

  it("is true once the chat moved to another account of the same agent", () => {
    const session = codexSession({ providerAccountId: "account-a" });
    const h = hooks();
    ensureRuntime(session, () => h.value);
    const moved: Session = {
      ...session,
      providerAccountId: "account-b",
      pendingSwitch: fromCodex({ fromProviderAccountId: "account-a" }),
    };
    expect(runtimeOutgoing(moved)).toBe(true);
  });

  it("is false again when the user picks the first agent and account back", () => {
    const session = codexSession({ providerAccountId: "account-a" });
    const h = hooks();
    ensureRuntime(session, () => h.value);
    const back: Session = {
      ...session,
      pendingSwitch: fromCodex({ fromProviderAccountId: "account-a" }),
    };
    expect(runtimeOutgoing(back)).toBe(false);
  });

  it("does not take an account id the chat got without a switch as a move", () => {
    const session = codexSession();
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing({ ...session, providerAccountId: "account-a" })).toBe(false);
  });

  it("is false for a runtime made while the switch waits to be sent: it is the new agent's", () => {
    const session = movedToClaude(codexSession());
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing(session)).toBe(false);
    // The turn's start clears the waiting switch.
    expect(runtimeOutgoing({ ...session, pendingSwitch: undefined })).toBe(false);
  });

  it("is false for a runtime made for the new account while that switch waits", () => {
    const session = codexSession({
      providerAccountId: "account-b",
      pendingSwitch: fromCodex({ fromProviderAccountId: "account-a" }),
    });
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing(session)).toBe(false);
  });
});

describe("a runtime restored after a quit", () => {
  it("still knows which agent its saved state was for", async () => {
    const session = codexSession();
    const first = hooks();
    const runtime = ensureRuntime(session, () => first.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    expect(loadRuntimeState(session.id)?.turn?.request.id).toBe("m1");
    // The quit: the window's runtimes are gone, what they saved is not.
    resetRuntimes();
    const moved = movedToClaude(session);
    const second = hooks();
    ensureRuntime(moved, () => second.value);
    expect(runtimeOutgoing(moved)).toBe(true);
  });

  it("knows a state saved by the new agent's first turn as the new agent's", async () => {
    const session = movedToClaude(codexSession());
    const first = hooks();
    const runtime = ensureRuntime(session, () => first.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    resetRuntimes();
    const second = hooks();
    ensureRuntime(session, () => second.value);
    expect(runtimeOutgoing(session)).toBe(false);
  });

  it("takes a state saved by an older build as the agent the chat is leaving", () => {
    const session = movedToClaude(codexSession());
    saveRuntimeState({
      sessionId: session.id,
      phase: "idle",
      queue: [message("q1")],
      queuePaused: true,
    });
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing(session)).toBe(true);
  });

  it("takes a state saved by an older build as the chat's own when no switch waits", () => {
    const session = codexSession();
    saveRuntimeState({
      sessionId: session.id,
      phase: "idle",
      queue: [message("q1")],
      queuePaused: true,
    });
    const h = hooks();
    ensureRuntime(session, () => h.value);
    expect(runtimeOutgoing(session)).toBe(false);
  });
});

describe("retireRuntime", () => {
  it("resolves at once for a chat with no runtime", async () => {
    await expect(retireRuntime("nobody")).resolves.toBeUndefined();
  });

  it("takes an idle runtime away at once, with what it saved", async () => {
    const session = codexSession({ queuedMessages: [message("q1")], queueStatus: "paused" });
    const h = hooks();
    const runtime = ensureRuntime(session, () => h.value);
    runtime.dispatch({ type: "queue.pause" });
    const dispose = vi.spyOn(runtime, "dispose");
    const retired = retireRuntime(session.id);
    expect(runtimeFor(session.id)).toBeUndefined();
    expect(loadRuntimeState(session.id)).toBeUndefined();
    await retired;
    await flush();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("lets a turn that is being stopped end out of sight, and drops the runtime once it is down", async () => {
    const session = codexSession();
    const old = hooks();
    const runtime = ensureRuntime(session, () => old.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    old.turns[0].sink.accepted();
    runtime.dispatch({ type: "stop" });
    const dispose = vi.spyOn(runtime, "dispose");
    const drawn = old.changed.length;
    let down = false;
    const retired = retireRuntime(session.id).then(() => {
      down = true;
    });
    // The chat is free for the new agent's runtime at once.
    expect(runtimeFor(session.id)).toBeUndefined();
    const moved = movedToClaude(session);
    const fresh = hooks();
    const next = ensureRuntime(moved, () => fresh.value);
    expect(next).not.toBe(runtime);
    expect(runtimeOutgoing(moved)).toBe(false);
    await flush();
    expect(down).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    // The old turn ends: nobody is told, and it is over for good.
    old.turns[0].finish({ status: "interrupted" });
    await retired;
    await flush();
    expect(down).toBe(true);
    expect(old.changed.length).toBe(drawn);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(runtimeFor(session.id)).toBe(next);
  });

  it("never lets the retired runtime save over the new one's state", async () => {
    const session = codexSession();
    const old = hooks();
    const runtime = ensureRuntime(session, () => old.value);
    runtime.dispatch({ type: "send", message: message("old-turn"), mode: "queue" });
    await flush();
    old.turns[0].sink.accepted();
    runtime.dispatch({ type: "stop" });
    const retired = retireRuntime(session.id);
    const moved = movedToClaude(session);
    const fresh = hooks();
    const next = ensureRuntime(moved, () => fresh.value);
    next.dispatch({ type: "send", message: message("new-turn"), mode: "queue" });
    await flush();
    expect(loadRuntimeState(session.id)?.turn?.request.id).toBe("new-turn");
    old.turns[0].finish({ status: "interrupted" });
    await retired;
    await flush();
    expect(loadRuntimeState(session.id)?.turn?.request.id).toBe("new-turn");
  });

  it("keeps a late event of the retired turn away from the chat", async () => {
    const session = codexSession();
    const events: string[] = [];
    const old = hooks({ event: (_id, event) => events.push(event.type) });
    const runtime = ensureRuntime(session, () => old.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    old.turns[0].sink.accepted();
    runtime.dispatch({ type: "stop" });
    const before = events.length;
    const retired = retireRuntime(session.id);
    old.turns[0].finish({ status: "failed", error: "went away" });
    await retired;
    await flush();
    expect(events.length).toBe(before);
  });
});

describe("a retired runtime", () => {
  it("kills only the agent it was made for when its stop falls back to a kill", async () => {
    vi.useFakeTimers();
    try {
      const session = codexSession();
      const cancel = vi.fn(async () => undefined);
      const kill = vi.fn(async () => undefined);
      const old = hooks({ cancelTurn: cancel, killTurn: kill });
      const runtime = ensureRuntime(session, () => old.value);
      runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
      await vi.advanceTimersByTimeAsync(0);
      old.turns[0].sink.accepted();
      // The stop itself is still the chat's own.
      runtime.dispatch({ type: "stop" });
      expect(cancel).toHaveBeenLastCalledWith(session.id);
      void retireRuntime(session.id);
      await vi.advanceTimersByTimeAsync(STOP_KILL_AFTER_MS);
      expect(kill).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenLastCalledWith(session.id, "codex");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is down only once the kill its stop fell back to has landed", async () => {
    vi.useFakeTimers();
    try {
      const session = codexSession();
      let landed = () => {};
      const old = hooks({
        killTurn: () =>
          new Promise<void>((resolve) => {
            landed = resolve;
          }),
      });
      const runtime = ensureRuntime(session, () => old.value);
      runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
      await vi.advanceTimersByTimeAsync(0);
      old.turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      let down = false;
      void retireRuntime(session.id).then(() => {
        down = true;
      });
      await vi.advanceTimersByTimeAsync(STOP_KILL_AFTER_MS);
      // The turn has settled, the child may still be writing.
      expect(runtime.snapshot().phase).toBe("idle");
      expect(down).toBe(false);
      landed();
      await vi.advanceTimersByTimeAsync(0);
      expect(down).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is still dropped when the kill its stop fell back to fails", async () => {
    vi.useFakeTimers();
    try {
      const session = codexSession();
      const old = hooks({ killTurn: () => Promise.reject(new Error("no exit")) });
      const runtime = ensureRuntime(session, () => old.value);
      runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
      await vi.advanceTimersByTimeAsync(0);
      old.turns[0].sink.accepted();
      runtime.dispatch({ type: "stop" });
      const dispose = vi.spyOn(runtime, "dispose");
      let down = false;
      void retireRuntime(session.id).then(() => {
        down = true;
      });
      await vi.advanceTimersByTimeAsync(STOP_KILL_AFTER_MS);
      await vi.advanceTimersByTimeAsync(0);
      expect(down).toBe(true);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never starts a message it still holds once its turn is down", async () => {
    const session = codexSession();
    const old = hooks();
    const runtime = ensureRuntime(session, () => old.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    old.turns[0].sink.accepted();
    runtime.dispatch({ type: "stop" });
    // Sent while the stop lands: it waits with no hold of its own.
    runtime.dispatch({ type: "send", message: message("m2"), mode: "queue" });
    const retired = retireRuntime(session.id);
    old.turns[0].finish({ status: "interrupted" });
    await retired;
    await flush();
    expect(old.turns.map((turn) => turn.request.id)).toEqual(["m1"]);
  });

  it("does not show a follow-up the old agent took after the chat left", async () => {
    const session = codexSession();
    let guard: SteerGuard | undefined;
    let taken = () => {};
    const old = hooks({
      steerTurn: (_id, _message, g) =>
        new Promise<void>((resolve) => {
          guard = g;
          taken = resolve;
        }),
    });
    const runtime = ensureRuntime(session, () => old.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    old.turns[0].sink.accepted();
    runtime.dispatch({ type: "send", message: message("follow-up"), mode: "steer" });
    await flush();
    expect(guard?.waiting()).toBe(true);
    void retireRuntime(session.id);
    // The chat took the row for the new agent: the old one's answer shows nothing.
    expect(guard?.waiting()).toBe(false);
    expect(guard?.beginDelivery()).toBe(false);
    taken();
    old.turns[0].finish({ status: "interrupted" });
    await flush();
  });

  it("refuses a follow-up sent to it after the chat left", async () => {
    const session = codexSession();
    const steer = vi.fn(async () => undefined);
    const old = hooks({ steerTurn: steer });
    const runtime = ensureRuntime(session, () => old.value);
    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    old.turns[0].sink.accepted();
    void retireRuntime(session.id);
    runtime.dispatch({ type: "send", message: message("late"), mode: "steer" });
    await flush();
    expect(steer).not.toHaveBeenCalled();
    old.turns[0].finish({ status: "interrupted" });
    await flush();
  });
});
