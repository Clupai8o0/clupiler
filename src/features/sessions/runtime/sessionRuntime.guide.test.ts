import { describe, expect, it } from "vitest";
import { TurnNotReadyError } from "../../../integrations/harness/core/types";
import { STEER_GRACE_MS } from "../model/messageQueue";
import { GUIDANCE_START_WAIT_MS, GuidanceRefused } from "./runtimeTypes";
import { flush, message, setup } from "./sessionRuntime.testkit";

// Guidance comes from whoever manages the chat (the Operator). It is for the
// running turn only: it joins that turn or is refused. It is never one of the
// chat's own rows, so it never waits in the queue, never starts a turn, is
// never held and is never kept by a quit.

type Harness = ReturnType<typeof setup>;

/** The promise with its outcome recorded, so a test can look without awaiting. */
function guide(h: Harness, id = "g") {
  const outcome: { done?: true; error?: unknown } = {};
  const promise = h.runtime.guide(message(id)).then(
    () => {
      outcome.done = true;
    },
    (error: unknown) => {
      outcome.error = error;
    },
  );
  return { outcome, promise };
}

function running(extra?: Parameters<typeof setup>[0]) {
  const h = setup(extra);
  h.send("a");
  h.turns[0].sink.accepted();
  return h;
}

/** Nothing of the guidance is left anywhere a chat's own message could be. */
function gone(h: Harness, id = "g") {
  const snapshot = h.runtime.snapshot();
  expect(snapshot.queue.map((m) => m.id)).not.toContain(id);
  expect(snapshot.pendingSteers.map((m) => m.id)).not.toContain(id);
  expect(snapshot.steeringIds).not.toContain(id);
  expect(snapshot.heldIds).not.toContain(id);
  expect(snapshot.holds.some((hold) => hold.key.endsWith(`:${id}`))).toBe(false);
  expect(h.runtime.unsent().map((m) => m.id)).not.toContain(id);
}

const refusedWith = (outcome: { error?: unknown }, reason: string) => {
  expect(outcome.error).toBeInstanceOf(GuidanceRefused);
  expect((outcome.error as GuidanceRefused).reason).toBe(reason);
};

describe("SessionRuntime guide", () => {
  it("joins the running turn and resolves once the provider has taken it", async () => {
    const h = running();
    const g = guide(h);
    expect(h.steers.map((s) => s.message.id)).toEqual(["g"]);
    expect(h.runtime.snapshot().steeringIds).toEqual(["g"]);
    expect(h.runtime.snapshot().pendingSteers).toEqual([]);
    expect(h.ids()).toEqual([]);
    await flush();
    expect(g.outcome).toEqual({});
    h.steers[0].guard.beginDelivery();
    h.steers[0].resolve();
    await flush();
    expect(g.outcome).toEqual({ done: true });
    gone(h);
    expect(h.turns).toHaveLength(1);
    expect(h.runtime.snapshot().phase).toBe("running");
  });

  it("is refused when no turn runs, and starts none", async () => {
    const h = setup();
    const g = guide(h);
    await flush();
    refusedWith(g.outcome, "not-busy");
    expect(h.turns).toHaveLength(0);
    expect(h.steers).toHaveLength(0);
    gone(h);
  });

  it("is refused after the turn has ended, and starts none", async () => {
    const h = running();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    const g = guide(h);
    await flush();
    refusedWith(g.outcome, "not-busy");
    expect(h.turns).toHaveLength(1);
    gone(h);
  });

  it("is refused, not queued, when the agent cannot take a follow-up mid-turn", async () => {
    const h = running({ abilities: { steer: false } });
    const g = guide(h);
    await flush();
    refusedWith(g.outcome, "unsupported");
    expect(h.steers).toHaveLength(0);
    gone(h);
  });

  it("is refused while the turn is stopping", async () => {
    const h = running();
    h.runtime.dispatch({ type: "stop" });
    const g = guide(h);
    await flush();
    refusedWith(g.outcome, "not-busy");
    expect(h.steers).toHaveLength(0);
    gone(h);
  });

  it("is refused while the chat compacts", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    const g = guide(h);
    await flush();
    refusedWith(g.outcome, "not-busy");
    expect(h.steers).toHaveLength(0);
    gone(h);
  });

  it("is refused once the runtime is disposed", async () => {
    const h = setup();
    void h.runtime.dispose();
    const g = guide(h);
    await flush();
    refusedWith(g.outcome, "disposed");
  });

  it("waits for a starting turn to be accepted, in no visible list", async () => {
    const h = setup();
    h.send("a");
    const g = guide(h);
    await flush();
    expect(g.outcome).toEqual({});
    expect(h.steers).toHaveLength(0);
    expect(h.runtime.snapshot().pendingSteers).toEqual([]);
    expect(h.ids()).toEqual([]);
    expect(h.runtime.unsent().map((m) => m.id)).not.toContain("g");
    h.turns[0].sink.accepted();
    await flush();
    expect(h.steers.map((s) => s.message.id)).toEqual(["g"]);
    h.steers[0].guard.beginDelivery();
    h.steers[0].resolve();
    await flush();
    expect(g.outcome).toEqual({ done: true });
    gone(h);
  });

  it("goes behind the follow-ups already waiting for the turn to be accepted", async () => {
    const h = setup();
    h.send("a");
    h.send("b", "steer");
    const g = guide(h);
    h.send("c", "steer");
    h.turns[0].sink.accepted();
    await flush();
    const order = h.steers.map((s) => s.message.id);
    expect([...order].sort()).toEqual(["b", "c", "g"]);
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("g"));
    for (const steer of h.steers) {
      steer.guard.beginDelivery();
      steer.resolve();
    }
    await flush();
    expect(g.outcome).toEqual({ done: true });
    expect(h.ids()).toEqual([]);
  });

  it("is still sent when it is given while the waiting follow-ups go out", async () => {
    const h = setup();
    h.send("a");
    h.send("b", "steer");
    let g: ReturnType<typeof guide> | undefined;
    h.runtime.subscribe((snapshot) => {
      if (!g && snapshot.steeringIds.includes("b")) g = guide(h);
    });
    h.turns[0].sink.accepted();
    await flush();
    expect(h.steers.map((s) => s.message.id)).toEqual(["b", "g"]);
    for (const steer of h.steers) {
      steer.guard.beginDelivery();
      steer.resolve();
    }
    await flush();
    expect(g?.outcome).toEqual({ done: true });
  });

  it("is refused when a starting turn ends before it was accepted", async () => {
    const h = setup();
    h.send("a");
    h.send("b", "steer");
    const g = guide(h);
    h.turns[0].resolve({ status: "completed" });
    await flush();
    refusedWith(g.outcome, "missed");
    gone(h);
    // The chat's own follow-up still runs next; the guidance does not.
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "b"]);
    expect(h.steers).toHaveLength(0);
  });

  it("is refused, not put first in the queue, when it misses the turn", async () => {
    const h = running();
    const g = guide(h);
    h.steers[0].reject(new TurnNotReadyError("turn ended"));
    await flush();
    refusedWith(g.outcome, "missed");
    gone(h);
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.runtime.snapshot().phase).toBe("idle");
  });

  it("rejects with the provider's error and leaves no row and no hold", async () => {
    const h = running();
    h.send("q", "queue");
    const g = guide(h);
    const error = new Error("the agent said no");
    h.steers[0].reject(error);
    await flush();
    expect(g.outcome.error).toBe(error);
    gone(h);
    expect(h.runtime.snapshot().heldIds).toEqual([]);
    // The chat's own queued row is not held by it and runs next.
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "q"]);
  });

  it("rejects when the turn ends and the provider never confirms it", async () => {
    const h = running();
    const g = guide(h);
    h.steers[0].guard.beginDelivery();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(g.outcome).toEqual({});
    h.advance(STEER_GRACE_MS);
    await flush();
    expect(g.outcome.error).toBeInstanceOf(Error);
    expect(g.outcome.error).not.toBeInstanceOf(GuidanceRefused);
    gone(h);
    expect(h.runtime.snapshot().heldIds).toEqual([]);
    expect(h.turns).toHaveLength(1);
  });

  it("still resolves when the provider confirms it after the turn ended", async () => {
    const h = running();
    const g = guide(h);
    h.steers[0].guard.beginDelivery();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    h.steers[0].resolve();
    await flush();
    expect(g.outcome).toEqual({ done: true });
    gone(h);
  });

  it("is refused, never held, when Stop cuts it off before the provider has it", async () => {
    const h = running();
    h.send("q", "queue");
    const g = guide(h);
    h.runtime.dispatch({ type: "stop" });
    h.steers[0].reject(new TurnNotReadyError("stopped"));
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    refusedWith(g.outcome, "missed");
    gone(h);
    // Stop holds the chat's own row as before, and nothing else.
    expect(h.runtime.snapshot().heldIds).toEqual(["q"]);
    expect(h.turns).toHaveLength(1);
  });

  it("is refused when a failed turn ends before it was accepted", async () => {
    const h = setup();
    h.send("a");
    const g = guide(h);
    h.turns[0].resolve({ status: "failed", error: "boom" });
    await flush();
    refusedWith(g.outcome, "missed");
    gone(h);
    expect(h.runtime.snapshot().phase).toBe("failed");
  });

  it("is not kept by a quit while the provider has it", async () => {
    const h = running();
    h.send("f", "steer");
    guide(h);
    await flush();
    expect(h.runtime.unsent().map((m) => m.id)).toEqual(["f"]);
  });

  it("does not change what a follow-up of the chat's own does beside it", async () => {
    const h = running();
    const g = guide(h);
    h.send("f", "steer");
    h.steers[0].guard.beginDelivery();
    h.steers[0].resolve();
    // The chat's own follow-up misses the turn: it runs next, as before.
    h.steers[1].reject(new TurnNotReadyError("turn ended"));
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(g.outcome).toEqual({ done: true });
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "f"]);
  });

  it("takes two pieces of guidance in the order they were given", async () => {
    const h = running();
    const first = guide(h, "g1");
    const second = guide(h, "g2");
    await flush();
    expect(h.steers.map((s) => s.message.id)).toEqual(["g1", "g2"]);
    h.steers[0].guard.beginDelivery();
    h.steers[0].resolve();
    h.steers[1].reject(new Error("no"));
    await flush();
    expect(first.outcome).toEqual({ done: true });
    expect(second.outcome.error).toBeInstanceOf(Error);
    gone(h, "g1");
    gone(h, "g2");
  });

  it("lets the chat's queue go on when the provider confirms it after the turn ended", async () => {
    const h = running();
    h.send("q", "queue");
    const g = guide(h);
    h.steers[0].guard.beginDelivery();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    h.steers[0].resolve();
    await flush();
    expect(g.outcome).toEqual({ done: true });
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "q"]);
  });

  it("lets the chat's queue go on when the provider never confirms it", async () => {
    const h = running();
    h.send("q", "queue");
    const g = guide(h);
    h.steers[0].guard.beginDelivery();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    h.advance(STEER_GRACE_MS);
    await flush();
    expect(g.outcome.error).toBeInstanceOf(Error);
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "q"]);
  });

  it("does not leave a message sent after the turn waiting once it settles", async () => {
    const h = running();
    const g = guide(h);
    h.steers[0].guard.beginDelivery();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    h.send("b");
    await flush();
    h.steers[0].resolve();
    await flush();
    expect(g.outcome).toEqual({ done: true });
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "b"]);
  });

  it("gives up on a turn that is still starting after a short wait, and is not sent later", async () => {
    const h = setup();
    h.send("a");
    const g = guide(h);
    h.advance(GUIDANCE_START_WAIT_MS - 1);
    await flush();
    expect(g.outcome).toEqual({});
    h.advance(1);
    await flush();
    refusedWith(g.outcome, "starting");
    gone(h);
    h.turns[0].sink.accepted();
    await flush();
    expect(h.steers).toHaveLength(0);
    expect(h.runtime.snapshot().phase).toBe("running");
  });

  it("stays behind waiting follow-ups when it is given as the turn is accepted", async () => {
    const h = setup();
    h.send("a");
    h.send("b", "steer");
    let given = false;
    h.runtime.subscribe(() => {
      if (!given && h.runtime.snapshot().phase === "running") {
        given = true;
        guide(h);
      }
    });
    h.turns[0].sink.accepted();
    await flush();
    expect(given).toBe(true);
    expect(h.steers.map((s) => s.message.id)).toEqual(["b", "g"]);
  });
});
