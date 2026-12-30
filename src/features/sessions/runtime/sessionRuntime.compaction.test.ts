import { describe, expect, it } from "vitest";
import { STOP_KILL_AFTER_MS } from "./sessionRuntime";
import { flush, refused, setup } from "./sessionRuntime.testkit";

const BUSY = ["starting", "running", "stopping"];

describe("a compaction is a turn the runtime owns", () => {
  it("is busy while it compacts and idle once it has ended", async () => {
    const h = setup();
    expect(h.runtime.dispatch({ type: "compact" })).toMatchObject({
      accepted: true,
    });
    expect(h.port.compact).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot().compacting).toBe(true);
    expect(BUSY).toContain(h.runtime.snapshot().phase);
    h.compactions[0].resolve({ status: "completed" });
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({
      phase: "idle",
      compacting: false,
    });
    // No user turn was started for it.
    expect(h.turns).toHaveLength(0);
  });

  it("refuses a second compaction, and one while a turn runs", () => {
    const a = setup();
    a.runtime.dispatch({ type: "compact" });
    refused(a.runtime.dispatch({ type: "compact" }), "busy");
    expect(a.port.compact).toHaveBeenCalledTimes(1);

    const b = setup();
    b.send("a");
    refused(b.runtime.dispatch({ type: "compact" }), "busy");
    expect(b.port.compact).not.toHaveBeenCalled();
    expect(b.runtime.snapshot().compacting).toBe(false);
  });

  it("refuses when the agent cannot compact", () => {
    const h = setup();
    delete (h.port as { compact?: unknown }).compact;
    refused(h.runtime.dispatch({ type: "compact" }), "unsupported");
    expect(h.runtime.snapshot().compacting).toBe(false);
    expect(h.runtime.snapshot().phase).toBe("idle");
  });

  it("holds a message sent meanwhile and sends it when the compaction ends", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    // Steering is the default follow-up: a compaction cannot take a steer.
    h.send("m1", "steer");
    h.send("m2", "queue");
    expect(h.port.steer).not.toHaveBeenCalled();
    expect(h.turns).toHaveLength(0);
    expect(h.ids()).toEqual(["m1", "m2"]);
    expect(h.runtime.snapshot().queuePaused).toBe(false);
    h.compactions[0].resolve({ status: "completed" });
    await flush();
    expect(h.runtime.snapshot().compacting).toBe(false);
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].request.id).toBe("m1");
    expect(h.ids()).toEqual(["m2"]);
  });

  it("Stop cancels the compaction once and ends it when the provider confirms", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    expect(h.runtime.dispatch({ type: "stop" })).toMatchObject({
      accepted: true,
    });
    h.runtime.dispatch({ type: "stop" });
    expect(h.port.cancel).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot().phase).toBe("stopping");
    h.compactions[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({
      phase: "idle",
      compacting: false,
      lastEnding: { status: "stopped" },
    });
    expect(h.port.kill).not.toHaveBeenCalled();
    expect(h.timers.size).toBe(0);
  });

  it("kills a compaction that ignores Stop at the stop deadline", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    h.runtime.dispatch({ type: "stop" });
    h.advance(STOP_KILL_AFTER_MS - 1);
    expect(h.port.kill).not.toHaveBeenCalled();
    h.advance(1);
    await flush();
    expect(h.port.kill).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot()).toMatchObject({
      phase: "idle",
      compacting: false,
      lastEnding: { status: "stopped" },
    });
    // A late answer from the killed compaction changes nothing.
    const snapshot = h.runtime.snapshot();
    h.compactions[0].resolve({ status: "completed" });
    await flush();
    expect(h.runtime.snapshot()).toBe(snapshot);
  });

  it("after Stop, holds what waited and runs what is sent next", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    h.send("waited");
    h.runtime.dispatch({ type: "stop" });
    h.compactions[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({
      phase: "idle",
      queuePaused: true,
      heldIds: ["waited"],
    });
    expect(h.turns).toHaveLength(0);
    h.send("next");
    expect(h.turns[0].request.id).toBe("next");
    expect(h.ids()).toEqual(["waited"]);
  });

  it("after a failed compaction, holds what waited instead of sending it", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    h.send("waited");
    h.compactions[0].resolve({ status: "failed", error: "no room" });
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({
      compacting: false,
      queuePaused: true,
      heldIds: ["waited"],
    });
    expect(h.turns).toHaveLength(0);
    // There is no user request to retry: the chat is free for the next send.
    refused(h.runtime.dispatch({ type: "retry" }), "not-failed");
    h.send("next");
    expect(h.turns[0].request.id).toBe("next");
  });

  it("treats a compaction that throws like one that failed", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    h.compactions[0].reject(new Error("child exited"));
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({
      compacting: false,
    });
    expect(BUSY).not.toContain(h.runtime.snapshot().phase);
    h.send("next");
    expect(h.turns[0].request.id).toBe("next");
  });

  it("forwards the compaction's events and saves like any turn", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    h.compactions[0].sink.accepted();
    h.compactions[0].sink.event({ type: "session.error", message: "note" });
    expect(h.onEvent).toHaveBeenCalledTimes(1);
    expect(h.persist).toHaveBeenCalled();
  });

  it("does not come back compacting after a restart", () => {
    const h = setup();
    h.runtime.dispatch({ type: "compact" });
    const saved = h.persist.mock.calls.at(-1)?.[0];
    const again = setup({ restore: saved });
    expect(again.runtime.snapshot().compacting).toBe(false);
    expect(BUSY).not.toContain(again.runtime.snapshot().phase);
    expect(again.port.compact).not.toHaveBeenCalled();
  });
});
