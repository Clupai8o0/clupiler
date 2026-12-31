import { describe, expect, it } from "vitest";
import { flush, message, refused, setup } from "./sessionRuntime.testkit";

// A report is a message the app delivers by itself: a chat this one started has finished.
// Nobody typed it, so it never joins a running turn and never jumps a queue that is held.

describe("SessionRuntime report", () => {
  const report = (h: ReturnType<typeof setup>, id: string) =>
    h.runtime.dispatch({ type: "report", message: message(id) });

  it("starts a turn at once when the chat is idle and nothing is held", () => {
    const h = setup();
    expect(report(h, "r")).toMatchObject({ accepted: true });
    expect(h.turns.map((t) => t.request.id)).toEqual(["r"]);
    expect(h.ids()).toEqual([]);
  });

  it("waits for the running turn and is never steered into it", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    expect(report(h, "r")).toMatchObject({ accepted: true });
    expect(h.steers).toHaveLength(0);
    expect(h.runtime.snapshot().pendingSteers).toEqual([]);
    expect(h.ids()).toEqual(["r"]);
    h.turns[0].resolve({ status: "completed" });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "r"]);
  });

  it("waits while the turn is still starting, instead of joining its steers", async () => {
    const h = setup();
    h.send("a");
    report(h, "r");
    expect(h.runtime.snapshot().pendingSteers).toEqual([]);
    expect(h.ids()).toEqual(["r"]);
    h.turns[0].sink.accepted();
    await flush();
    expect(h.steers).toHaveLength(0);
  });

  it("goes behind the messages already waiting", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b", "queue");
    report(h, "r");
    h.send("c", "queue");
    expect(h.ids()).toEqual(["b", "r", "c"]);
  });

  it("is held with the rows a Stop held, and does not wake the chat", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("q", "queue");
    h.runtime.dispatch({ type: "stop" });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.runtime.snapshot().heldIds).toEqual(["q"]);

    report(h, "r");
    expect(h.turns).toHaveLength(1);
    expect(h.ids()).toEqual(["q", "r"]);
    expect(h.runtime.snapshot()).toMatchObject({ queuePaused: true, heldIds: ["q", "r"] });

    h.runtime.dispatch({ type: "queue.resume" });
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "q"]);
    h.turns[1].sink.accepted();
    h.turns[1].resolve({ status: "completed" });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "q", "r"]);
  });

  it("waits behind a turn that hit the usage limit, though nothing else is waiting", async () => {
    const h = setup();
    h.send("limited");
    h.turns[0].sink.accepted();
    h.turns[0].sink.event({ type: "usage.limited" });
    h.turns[0].resolve({ status: "failed", error: "Usage limit reached" });
    await flush();
    expect(h.runtime.snapshot().failure).toMatchObject({ kind: "limit" });

    report(h, "r");
    expect(h.turns).toHaveLength(1);
    expect(h.ids()).toEqual(["r"]);
    expect(h.runtime.snapshot()).toMatchObject({ queuePaused: true, heldIds: ["r"] });

    h.runtime.dispatch({ type: "queue.release", owner: "failure" });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["limited", "r"]);
  });

  it("still starts at once after a turn that failed for another reason", async () => {
    const h = setup();
    h.send("crashed");
    h.turns[0].sink.accepted();
    h.turns[0].resolve({ status: "failed", error: "boom" });
    await flush();
    report(h, "r");
    expect(h.turns.map((t) => t.request.id)).toEqual(["crashed", "r"]);
  });

  it("waits when the app says the chat is at its usage limit", async () => {
    const h = setup();
    h.runtime.dispatch({ type: "report", message: message("r"), atLimit: true });
    expect(h.turns).toHaveLength(0);
    expect(h.runtime.snapshot()).toMatchObject({ queuePaused: true, heldIds: ["r"] });
    // The same report again is still one row.
    h.runtime.dispatch({ type: "report", message: message("r"), atLimit: true });
    expect(h.ids()).toEqual(["r"]);

    h.runtime.dispatch({ type: "queue.release", owner: "failure" });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["r"]);
  });

  it("starts at once when the app says the limit is over, though the last turn hit it", async () => {
    const h = setup();
    h.send("limited");
    h.turns[0].sink.accepted();
    h.turns[0].sink.event({ type: "usage.limited" });
    h.turns[0].resolve({ status: "failed", error: "Usage limit reached" });
    await flush();
    // The user picked another model: the chat's limit is gone, no turn ran yet.
    h.runtime.dispatch({ type: "report", message: message("r"), atLimit: false });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["limited", "r"]);
  });

  it("is held with the rows the user paused", () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("q", "queue");
    h.runtime.dispatch({ type: "queue.pause" });
    report(h, "r");
    expect(h.ids()).toEqual(["q", "r"]);
    expect(h.runtime.snapshot().heldIds).toEqual(["q", "r"]);
  });

  it("is held with the rows a failed turn held", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("q", "queue");
    h.turns[0].resolve({ status: "failed", error: "boom" });
    await flush();
    report(h, "r");
    expect(h.turns).toHaveLength(1);
    expect(h.runtime.snapshot()).toMatchObject({ phase: "failed", heldIds: ["q", "r"] });
  });

  it("stays behind held rows while a later message runs, and waits for Resume", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("q", "queue");
    h.runtime.dispatch({ type: "stop" });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    h.send("new");
    h.turns[1].sink.accepted();
    report(h, "r");
    expect(h.ids()).toEqual(["q", "r"]);
    h.turns[1].resolve({ status: "completed" });
    await flush();
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "new"]);
    expect(h.runtime.snapshot().heldIds).toEqual(["q", "r"]);
  });

  it("runs at once after a Stop that held nothing", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.runtime.dispatch({ type: "stop" });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    report(h, "r");
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "r"]);
  });

  it("drops a report it already has: waiting, held or running", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    report(h, "r");
    const before = h.runtime.snapshot().revision;
    expect(report(h, "r")).toMatchObject({ accepted: true });
    expect(h.ids()).toEqual(["r"]);
    expect(h.runtime.snapshot().revision).toBe(before);

    h.runtime.dispatch({ type: "stop" });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    expect(h.runtime.snapshot().heldIds).toEqual(["r"]);
    report(h, "r");
    expect(h.ids()).toEqual(["r"]);

    h.runtime.dispatch({ type: "queue.resume" });
    expect(h.turns.map((t) => t.request.id)).toEqual(["a", "r"]);
    report(h, "r");
    expect(h.ids()).toEqual([]);
    h.turns[1].sink.accepted();
    h.turns[1].resolve({ status: "completed" });
    await flush();
    expect(h.turns).toHaveLength(2);
  });

  it("replaces a waiting row in place and keeps its hold", async () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    h.send("b", "queue");
    report(h, "r");
    h.send("c", "queue");
    expect(
      h.runtime.dispatch({ type: "queue.replace", message: { ...message("r"), text: "shorter" } }),
    ).toMatchObject({ accepted: true });
    expect(h.ids()).toEqual(["b", "r", "c"]);
    expect(h.runtime.snapshot().queue[1]).toMatchObject({ id: "r", text: "shorter" });

    h.runtime.dispatch({ type: "stop" });
    h.turns[0].resolve({ status: "interrupted" });
    await flush();
    h.runtime.dispatch({ type: "queue.replace", message: { ...message("r"), text: "shortest" } });
    expect(h.runtime.snapshot().heldIds).toEqual(["b", "r", "c"]);
    expect(h.runtime.snapshot().queue[1]).toMatchObject({ id: "r", text: "shortest" });
  });

  it("refuses to replace a row that is not waiting", () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    refused(h.runtime.dispatch({ type: "queue.replace", message: message("a") }), "unknown-message");
    refused(h.runtime.dispatch({ type: "queue.replace", message: message("nope") }), "unknown-message");
  });

  it("saves a waiting report with the queue", () => {
    const h = setup();
    h.send("a");
    h.turns[0].sink.accepted();
    report(h, "r");
    const saved = h.persist.mock.calls.at(-1)?.[0] as { queue: { id: string }[] };
    expect(saved.queue.map((m) => m.id)).toEqual(["r"]);
  });
});
