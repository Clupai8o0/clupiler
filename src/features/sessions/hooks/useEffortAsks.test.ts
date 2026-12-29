import { beforeAll, describe, expect, it } from "vitest";
import type { Session } from "../model/session";
import {
  effortBeforeQueueDrain,
  effortSteps,
  newEffortAskState,
} from "./useEffortAsks";
import { withEffortChange } from "../model/effortAsk";
import { setHarnessModels } from "../model/models";
import { TurnNotReadyError } from "../runtime/runtimeTypes";
import { projectRuntime } from "../runtime/appRuntimes";
import { flush, setup } from "../runtime/sessionRuntime.testkit";

const model = { id: "claude:opus-5-5" };
const setting = { id: "effort" };

beforeAll(() => {
  setHarnessModels("claude", [
    {
      id: "claude:opus-5-5",
      harness: "claude",
      name: "Claude Opus 5.5",
      nativeId: "claude-opus-5-5",
      settings: [
        {
          id: "effort",
          label: "Reasoning",
          kind: "select",
          value: "high",
          options: [
            { value: "max", label: "Max" },
            { value: "xhigh", label: "Extra High" },
            { value: "high", label: "High" },
            { value: "medium", label: "Medium" },
            { value: "low", label: "Low" },
          ],
        },
      ],
    },
  ]);
});

function session(text: string, busy: boolean, effort = "low"): Session {
  return {
    id: "s1",
    harness: "claude",
    model: model.id,
    modelSettings: { [setting.id]: effort },
    runtimeMode: "full-access",
    title: "t",
    cwd: "/tmp",
    busy,
    blocks: [
      { id: "u1", role: "user", text: "go", sentAt: 1, startedAt: 1 },
      ...(text ? [{ id: "a1", role: "assistant", text }] : []),
    ],
  } as unknown as Session;
}

describe("effortSteps", () => {
  /** The App's wiring: a turn's end sets the effort and queues the send-on. */
  function wired() {
    const kit = setup();
    const { runtime, port } = kit;
    let current = session("", false);
    let previous = runtime.snapshot();
    const started: string[] = [];
    runtime.subscribe((snapshot) => {
      current = projectRuntime(current, snapshot);
      const drain = effortBeforeQueueDrain(current, snapshot, previous);
      previous = snapshot;
      if (drain?.change) current = withEffortChange(current, drain.change);
      if (drain?.resume) {
        runtime.dispatch({ type: "queue.first", message: drain.resume });
      }
    });
    const start = port.start.getMockImplementation()!;
    port.start.mockImplementation((request, sink) => {
      started.push(`${request.text} @${current.modelSettings.effort}`);
      return start(request, sink);
    });
    const reply = (text: string) => {
      current = { ...current, blocks: session(text, false).blocks };
    };
    return { ...kit, started, reply, session: () => current };
  }

  it("finishes the stopped task at the new effort, then runs the queue", async () => {
    const { turns, send, started, reply, session: now, ids } = wired();
    send("first");
    turns[0].sink.accepted();
    send("next");
    send("last");
    reply("Effort: low now, high needed (big)");
    turns[0].resolve({ status: "completed" });
    await flush();
    expect(started).toEqual(["first @low", "Continue at high effort. @high"]);
    expect(ids()).toEqual(["next", "last"]);
    expect(now().blocks.filter((block) => block.role === "system")).toHaveLength(1);
    reply("Done.");
    turns[1].resolve({ status: "completed" });
    await flush();
    expect(started.slice(2)).toEqual(["next @high"]);
  });

  it("goes straight to the queue when the task was done, stopped or failed", async () => {
    for (const [text, stop, result] of [
      ["Effort: low now, high needed (big)\n\nDone.", false, { status: "completed" }],
      ["Effort: low now, high needed (big)", true, { status: "interrupted" }],
      ["Effort: low now, high needed (big)", false, { status: "failed", error: "x" }],
    ] as const) {
      const { runtime, turns, send, started, reply } = wired();
      send("first");
      turns[0].sink.accepted();
      send("next");
      reply(text);
      if (stop) runtime.dispatch({ type: "stop" });
      turns[0].resolve(result);
      await flush();
      expect(started.some((entry) => entry.startsWith("Continue"))).toBe(false);
    }
  });

  it("sends on before a queue the app drains, and past a paused one", () => {
    const queued = [{ id: "q", text: "next", attachments: [] }];
    const ended = {
      ...session("Effort: low now, high needed (big)", false),
      queuedMessages: queued,
      queueStatus: "active" as const,
    };
    const state = newEffortAskState();
    effortSteps([session("", true)], state);
    expect(effortSteps([ended], state)).toEqual([
      expect.objectContaining({ kind: "change" }),
      expect.objectContaining({
        kind: "queue",
        message: expect.objectContaining({ text: "Continue at high effort." }),
      }),
    ]);
    expect(effortSteps([ended], state)).toEqual([]);

    const paused = newEffortAskState();
    effortSteps([session("", true)], paused);
    const held = { ...ended, queueStatus: "paused" as const };
    expect(effortSteps([held], paused).map((step) => step.kind)).toEqual(["change"]);
    const raised = { ...held, modelSettings: { [setting.id]: "high" } };
    expect(effortSteps([raised], paused).map((step) => step.kind)).toEqual(["send"]);
  });

  it("does not send on a turn that failed", () => {
    for (const queueStatus of ["active", "paused"] as const) {
      const state = newEffortAskState();
      effortSteps([session("", true)], state);
      const ended = {
        ...session("Effort: low now, high needed (big)", false),
        queuedMessages: [{ id: "q", text: "next", attachments: [] }],
        queueStatus,
      };
      const steps = effortSteps([ended], state, () => true);
      expect(steps.map((step) => step.kind)).toEqual(["change"]);
      expect(state.resumes.size).toBe(0);
    }
  });

  it("goes before a steer that misses the turn", async () => {
    const { turns, steers, send, started, reply } = wired();
    send("first");
    turns[0].sink.accepted();
    send("late", "steer");
    expect(steers).toHaveLength(1);
    reply("Effort: low now, high needed (big)");
    turns[0].resolve({ status: "completed" });
    await flush();
    steers[0].reject(new TurnNotReadyError("over"));
    await flush();
    expect(started).toEqual(["first @low", "Continue at high effort. @high"]);
    reply("Done.");
    turns[1].resolve({ status: "completed" });
    await flush();
    expect(started.slice(2)).toEqual(["late @high"]);
  });

  it("raises, then sends on once the new level is in the session", () => {
    const state = newEffortAskState();
    expect(effortSteps([session("", true)], state)).toEqual([]);
    const ended = session("Effort: low now, high needed (big)", false);
    const steps = effortSteps([ended], state);
    expect(steps).toEqual([
      expect.objectContaining({
        kind: "change",
        change: expect.objectContaining({ value: "high", direction: "raised" }),
      }),
    ]);
    const raised = { ...ended, modelSettings: { [setting.id]: "high" } };
    expect(effortSteps([raised], state)).toEqual([
      expect.objectContaining({ kind: "send", text: "Continue at high effort." }),
    ]);
    expect(effortSteps([raised], state)).toEqual([]);
  });

  it("lowers without sending, and a stop cancels the send-on", () => {
    const state = newEffortAskState();
    effortSteps([session("", true, "high")], state);
    const steps = effortSteps(
      [session("Effort: high now, low needed (small)\n\nDone.", false, "high")],
      state,
    );
    expect(steps.map((s) => s.kind)).toEqual(["change"]);

    const stopped = newEffortAskState();
    effortSteps([session("", true)], stopped);
    stopped.stopped.add("s1");
    const after = effortSteps(
      [session("Effort: low now, high needed (big)", false)],
      stopped,
    );
    expect(after.map((s) => s.kind)).toEqual(["change"]);
    expect(stopped.resumes.size).toBe(0);
  });

  it("ignores sessions first seen idle and busy flips without a new turn", () => {
    const state = newEffortAskState();
    const idle = session("Effort: low now, high needed (big)", false);
    expect(effortSteps([idle], state)).toEqual([]);
    effortSteps([session("", true)], state);
    effortSteps([idle], state);
    effortSteps([{ ...idle, busy: true }], state);
    expect(effortSteps([idle], state)).toEqual([]);
  });
});
