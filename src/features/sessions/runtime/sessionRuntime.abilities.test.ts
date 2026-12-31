import { describe, expect, it } from "vitest";
import { STOP_KILL_AFTER_MS } from "./runtimeTypes";
import { deferred, flush, setup } from "./sessionRuntime.testkit";

describe("an agent that cannot take a message mid-turn", () => {
  const noSteer = () => setup({ abilities: { steer: false } });

  it("queues a follow-up meant for the running turn, and sends it when the turn ends", async () => {
    const h = noSteer();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b", "steer");
    expect(h.port.steer).not.toHaveBeenCalled();
    expect(h.ids()).toEqual(["b"]);
    expect(h.runtime.snapshot()).toMatchObject({
      pendingSteers: [],
      steeringIds: [],
      queuePaused: false,
    });
    expect(h.runtime.snapshot().log.at(-1)?.reason).toMatch(/cannot steer/);
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(h.turns[1].request.id).toBe("b");
    expect(h.port.steer).not.toHaveBeenCalled();
  });

  it("queues it while the turn is still starting too", async () => {
    const h = noSteer();
    h.send("a");
    h.send("b", "steer");
    expect(h.runtime.snapshot().pendingSteers).toEqual([]);
    expect(h.ids()).toEqual(["b"]);
    h.turns[0].sink.accepted();
    await flush();
    expect(h.port.steer).not.toHaveBeenCalled();
  });

  it("keeps follow-ups in the order they were sent, whatever way each was sent", () => {
    const h = noSteer();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b", "steer");
    h.send("c", "queue");
    h.send("d", "steer");
    expect(h.ids()).toEqual(["b", "c", "d"]);
  });

  it("stops the turn for a queued message picked with Send now, then runs it before the rest", async () => {
    const h = noSteer();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b");
    h.send("c");
    expect(h.runtime.dispatch({ type: "queue.sendNow", id: "c" })).toMatchObject({ accepted: true });
    expect(h.port.steer).not.toHaveBeenCalled();
    expect(h.port.cancel).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot()).toMatchObject({ phase: "stopping", heldIds: [] });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.turns[1].request.id).toBe("c");
    h.turns[1].sink.accepted();
    h.turns[1].resolve({ status: "completed" });
    await flush();
    expect(h.turns[2].request.id).toBe("b");
  });

  it("kills an agent that must be killed to stop, then runs the message", async () => {
    const h = setup({ abilities: { steer: false, stop: "kill" } });
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b");
    h.runtime.dispatch({ type: "queue.sendNow", id: "b" });
    await flush();
    expect(h.port.kill).toHaveBeenCalledTimes(1);
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "b"]);
    // The stopped turn's late ending does not touch the new one.
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    h.turns[1].sink.accepted();
    expect(h.runtime.snapshot()).toMatchObject({ phase: "running", queue: [], heldIds: [] });
  });

  it("waits for a turn that is still starting before stopping it", async () => {
    const h = noSteer();
    h.send("a");
    h.send("b");
    h.runtime.dispatch({ type: "queue.sendNow", id: "b" });
    expect(h.port.cancel).not.toHaveBeenCalled();
    h.turns[0].sink.accepted();
    expect(h.port.cancel).toHaveBeenCalledTimes(1);
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.turns[1].request.id).toBe("b");
  });

  it("leaves a starting turn alone when the picked message was removed or is being edited", () => {
    for (const change of [
      { type: "queue.remove", id: "b" },
      { type: "queue.editing", id: "b" },
    ] as const) {
      const h = noSteer();
      h.send("a");
      h.send("b");
      h.runtime.dispatch({ type: "queue.sendNow", id: "b" });
      h.runtime.dispatch(change);
      h.turns[0].sink.accepted();
      expect(h.port.cancel).not.toHaveBeenCalled();
      expect(h.runtime.snapshot().phase).toBe("running");
    }
  });

  it("holds the message when Stop is pressed while Send now is stopping the turn", async () => {
    const h = noSteer();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b");
    h.runtime.dispatch({ type: "queue.sendNow", id: "b" });
    h.runtime.dispatch({ type: "stop" });
    expect(h.port.cancel).toHaveBeenCalledTimes(1);
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.runtime.snapshot().heldIds).toEqual(["b"]);
  });

  it("does not stop a compaction", () => {
    const h = noSteer();
    h.runtime.dispatch({ type: "compact" });
    h.compactions[0].sink.accepted();
    h.send("b");
    h.runtime.dispatch({ type: "queue.sendNow", id: "b" });
    expect(h.port.cancel).not.toHaveBeenCalled();
    expect(h.ids()).toEqual(["b"]);
  });

  it("only moves the message to the front when asked to wait (the phone's Send next)", () => {
    const h = noSteer();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b");
    h.send("c");
    h.runtime.dispatch({ type: "queue.sendNow", id: "c", wait: true });
    expect(h.port.cancel).not.toHaveBeenCalled();
    expect(h.runtime.snapshot().phase).toBe("running");
    expect(h.ids()).toEqual(["c", "b"]);
  });

  it("holds the message for every Stop, however often Send now was pressed between", async () => {
    const h = setup({ abilities: { steer: false, stop: "kill" } });
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b");
    for (let i = 0; i < 2; i++) {
      h.runtime.dispatch({ type: "queue.sendNow", id: "b" });
      h.runtime.dispatch({ type: "stop" });
    }
    await flush();
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.runtime.snapshot().heldIds).toEqual(["b"]);
  });

  it("leaves other holds alone", async () => {
    const h = noSteer();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b");
    h.runtime.dispatch({ type: "queue.pause" });
    h.send("c");
    h.runtime.dispatch({ type: "queue.sendNow", id: "c" });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.turns[1].request.id).toBe("c");
    expect(h.runtime.snapshot().heldIds).toEqual(["b"]);
  });

  it("still steers for an agent that can", () => {
    const h = setup({ abilities: {} });
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b", "steer");
    expect(h.port.steer).toHaveBeenCalledTimes(1);
  });
});

describe("an agent that needs longer to stop", () => {
  const slow = () => setup({ abilities: { stopKillAfterMs: 5000 } });

  it("waits the agent's own time before killing it", async () => {
    const h = slow();
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    h.advance(STOP_KILL_AFTER_MS);
    await flush();
    expect(h.port.kill).not.toHaveBeenCalled();
    expect(h.runtime.snapshot().phase).toBe("stopping");
    h.advance(5000 - STOP_KILL_AFTER_MS - 1);
    expect(h.port.kill).not.toHaveBeenCalled();
    h.advance(1);
    await flush();
    expect(h.port.kill).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot()).toMatchObject({ phase: "idle", lastEnding: { status: "stopped" } });
    expect(h.runtime.snapshot().log.at(-1)?.reason).toBe("stop fallback: killed after 5000 ms");
  });

  it("ends at once, with no kill, when the agent stops in time", async () => {
    const h = slow();
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    h.advance(200);
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({ phase: "idle", lastEnding: { status: "stopped" } });
    h.advance(5000);
    await flush();
    expect(h.port.kill).not.toHaveBeenCalled();
    expect(h.timers.size).toBe(0);
  });

  it("gives a closed chat's turn the same time", async () => {
    const h = slow();
    h.send("a");
    h.turns[0].sink.accepted();
    void h.runtime.dispose();
    h.advance(STOP_KILL_AFTER_MS);
    await flush();
    expect(h.port.kill).not.toHaveBeenCalled();
    h.advance(5000 - STOP_KILL_AFTER_MS);
    await flush();
    expect(h.port.kill).toHaveBeenCalledTimes(1);
  });
});

describe("an agent that gives no sign an interrupt landed", () => {
  const blind = () => setup({ abilities: { stop: "kill" } });

  it("is asked to stop and then killed at once, without waiting for an ending that may never come", async () => {
    const h = blind();
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    await flush();
    expect(h.port.cancel).toHaveBeenCalledTimes(1);
    expect(h.port.kill).toHaveBeenCalledTimes(1);
    expect(h.port.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      h.port.kill.mock.invocationCallOrder[0],
    );
    expect(h.runtime.snapshot()).toMatchObject({ phase: "idle", lastEnding: { status: "stopped" } });
    expect(h.timers.size).toBe(0);
  });

  it("kills even when asking it to stop fails", async () => {
    const h = blind();
    h.port.cancel.mockRejectedValue(new Error("pipe closed"));
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    await flush();
    expect(h.port.kill).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot().phase).toBe("idle");
  });

  it("waits for a slow stop request only until the deadline", async () => {
    const h = blind();
    h.port.cancel.mockImplementation(() => new Promise(() => {}));
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    await flush();
    expect(h.port.kill).not.toHaveBeenCalled();
    expect(h.runtime.snapshot().phase).toBe("stopping");
    h.advance(STOP_KILL_AFTER_MS);
    await flush();
    expect(h.port.kill).toHaveBeenCalledTimes(1);
    expect(h.runtime.snapshot().phase).toBe("idle");
  });

  it("reports the stop as finished only once the agent has exited", async () => {
    const h = blind();
    const exit = deferred<void>();
    h.port.kill.mockImplementation(() => exit.promise);
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    await flush();
    let finished = false;
    void h.runtime.stopped().then(() => {
      finished = true;
    });
    await flush();
    expect(finished).toBe(false);
    exit.resolve();
    await flush();
    expect(finished).toBe(true);
  });

  it("ignores the turn's own ending when it arrives after the kill", async () => {
    const h = blind();
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    await flush();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(h.runtime.snapshot()).toMatchObject({ phase: "idle", lastEnding: { status: "stopped" } });
    expect(h.port.kill).toHaveBeenCalledTimes(1);
  });

  it("does not kill an agent whose turn had ended before Stop was pressed", async () => {
    const h = blind();
    h.send("a");
    h.turns[0].sink.accepted();
    h.turns[0].resolve({ status: "completed" });
    await flush();
    h.runtime.dispatch({ type: "stop" });
    await flush();
    expect(h.port.kill).not.toHaveBeenCalled();
  });
});
