import { beforeEach, describe, expect, it, vi } from "vitest";
import { TurnNotReadyError } from "../../core/types";
import type { HarnessEvent, SendTurnInput } from "../../core/types";

// What the runtime needs from Pi and omp: "accepted" only for a prompt the agent took, a Stop
// during start-up that sends nothing more, a cancel that never swallows or leaks a message, and
// a failed message when the process dies mid-turn.

type Frame = { id?: string; type?: string } & Record<string, unknown>;
const wire = vi.hoisted(() => ({
  sent: [] as ({ id?: string; type?: string } & Record<string, unknown>)[],
  /** In order: "resolve", "spawn:<id>" when asked for, "spawned:<id>" when it is up, "kill:<id>". */
  childOps: [] as string[],
  spawnArgs: [] as string[][],
  binaryGate: undefined as Promise<void> | undefined,
  spawnGate: undefined as Promise<void> | undefined,
  /** A request type left unanswered, so a test can act while the adapter waits on it. */
  held: undefined as string | undefined,
  answers: {} as Record<string, unknown>,
  line: (_line: string) => {},
  exit: (_code: number | null) => {},
}));

vi.mock("../../core/child", () => {
  const resolve = async () => {
    wire.childOps.push("resolve");
    await wire.binaryGate;
    return { path: "/fake/agent" };
  };
  return {
    resolvePiBinary: resolve,
    resolveOmpBinary: resolve,
    spawnChild: async (id: string, _path: string, args: string[]) => {
      wire.childOps.push(`spawn:${id}`);
      wire.spawnArgs.push(args);
      await wire.spawnGate;
      wire.childOps.push(`spawned:${id}`);
    },
    killChild: async (id: string) => {
      wire.childOps.push(`kill:${id}`);
    },
    unwatchChild: () => undefined,
    watchChild: (_id: string, line: (l: string) => void, exit: (c: number | null) => void) => {
      wire.line = line;
      wire.exit = exit;
    },
    writeChild: async (_id: string, line: string) => {
      const frame = JSON.parse(line) as Frame;
      wire.sent.push(frame);
      const type = frame.type;
      if (type && frame.id != null && type in wire.answers && wire.held !== type) {
        queueMicrotask(() => reply(frame));
      }
    },
  };
});

function reply(frame: Frame) {
  wire.line(JSON.stringify({
    type: "response",
    id: frame.id,
    command: frame.type,
    success: true,
    data: wire.answers[frame.type ?? ""],
  }));
}

const pi = await import("./pi");
const omp = await import("../omp/omp");

const STATE = { sessionId: "ses-1", model: { provider: "fake", id: "fake-model", contextWindow: 200_000 } };
const ANSWERS: Record<string, unknown> = {
  get_state: STATE,
  set_model: { contextWindow: 200_000 },
  set_thinking_level: {},
  set_fast_mode: { enabled: true },
  prompt: {},
  steer: {},
  abort: {},
  get_session_stats: { contextUsage: { tokens: 1200, contextWindow: 200_000 } },
  get_commands: { commands: [] },
  get_available_commands: { commands: [] },
};

const AGENTS = [
  {
    id: "pi",
    send: pi.sendPiTurn,
    cancel: pi.cancelPiTurn,
    stop: pi.stopPiSession,
    steer: pi.steerPiTurn,
    bind: pi.bindPiSession,
    resumeFlag: "--session",
    /** A setting the start-up applies after the chat opens: the chat reports another model. */
    setting: { type: "set_model", state: { ...STATE, model: { ...STATE.model, id: "other-model" } }, settings: {} },
  },
  {
    id: "omp",
    send: omp.sendOmpTurn,
    cancel: omp.cancelOmpTurn,
    stop: omp.stopOmpSession,
    steer: omp.steerOmpTurn,
    bind: omp.bindOmpSession,
    resumeFlag: "--resume",
    setting: { type: "set_fast_mode", state: STATE, settings: { fast: "true" } },
  },
] as const;

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const sentOf = (type: string) => wire.sent.filter((frame) => frame.type === type);
const prompts = () => sentOf("prompt");
const spawns = () => wire.childOps.filter((op) => op.startsWith("spawn:"));
const errors = (events: HarnessEvent[]) => events.filter((event) => event.type === "session.error");
/** Answers the last request of a type that was left held. */
const answer = (type: string) => reply(sentOf(type).at(-1)!);
/** Fails the last request of a type that was left held. */
const refuse = (type: string, error: string) => {
  const frame = sentOf(type).at(-1)!;
  wire.line(JSON.stringify({ type: "response", id: frame.id, command: type, success: false, error }));
};
/** An extension asks the user to confirm something. */
const ask = (id: string) =>
  wire.line(JSON.stringify({ type: "extension_ui_request", id, method: "confirm", title: "Run it?", message: "" }));
/** The agent says the turn is over; the adapter then asks for the session's stats. */
const endTurn = () => wire.line(JSON.stringify({ type: "agent_end", willRetry: false }));
const waitFor = async (pred: () => boolean, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await tick();
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(wire.sent.map((m) => m.type))}; ops=${JSON.stringify(wire.childOps)}`,
  );
};
function gate() {
  let open = () => {};
  const closed = new Promise<void>((resolve) => { open = resolve; });
  return { closed, open };
}

describe.each(AGENTS)("$id on the session runtime", (agent) => {
  const MODEL = `${agent.id}:fake/fake-model`;
  const OTHER = `${agent.id}:fake/other-model`;
  let chat = 0;
  let sid = "";

  function base(events: HarnessEvent[] = [], more: Partial<SendTurnInput> = {}): SendTurnInput {
    return {
      sessionId: sid,
      cwd: "/repo",
      model: MODEL,
      runtimeMode: "supervised",
      text: "hey",
      attachments: [],
      onEvent: (event) => events.push(event),
      ...more,
    };
  }

  /** Sends a message and records how it ended, without throwing. */
  function send(input: SendTurnInput) {
    const result = { accepted: 0, settled: false, failed: undefined as unknown };
    void agent
      .send({ ...input, onAccepted: () => { result.accepted += 1; } })
      .catch((error) => { result.failed = error; })
      .finally(() => { result.settled = true; });
    return result;
  }

  /** What the runtime's Stop does: cancel, then the kill, without waiting for the cancel. */
  async function stop() {
    void agent.cancel(sid).catch(() => undefined);
    await agent.stop(sid);
  }

  /** One full message on a fresh chat, so later steps start from an idle, live process. */
  async function firstMessage() {
    const turn = send(base());
    await waitFor(() => prompts().length === 1, "the first prompt");
    endTurn();
    await waitFor(() => turn.settled, "the first message to end");
    expect(turn.failed).toBeUndefined();
  }

  beforeEach(() => {
    sid = `${agent.id}-${++chat}`;
    wire.sent.length = 0;
    wire.childOps.length = 0;
    wire.spawnArgs.length = 0;
    wire.binaryGate = undefined;
    wire.spawnGate = undefined;
    wire.held = undefined;
    wire.answers = { ...ANSWERS };
  });

  it("says accepted once the agent takes the prompt", async () => {
    wire.held = "prompt";
    const turn = send(base());
    await waitFor(() => prompts().length === 1, "the prompt");
    await tick();
    expect(turn.accepted).toBe(0);
    answer("prompt");
    await waitFor(() => turn.accepted === 1, "accepted");
    endTurn();
    await waitFor(() => turn.settled, "the message to end");
    expect(turn.failed).toBeUndefined();
    expect(turn.accepted).toBe(1);
    await agent.stop(sid);
  });

  it("does not say accepted for a prompt that was cancelled before the agent took it", async () => {
    wire.held = "prompt";
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => prompts().length === 1, "the prompt");
    await agent.cancel(sid);
    await waitFor(() => turn.settled, "the cancelled message to end");
    expect(turn.failed).toBeUndefined();
    expect(turn.accepted).toBe(0);
    expect(errors(events)).toEqual([]);
    await agent.stop(sid);
  });

  it("does not say accepted when the agent dies before taking the prompt", async () => {
    wire.held = "prompt";
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => prompts().length === 1, "the prompt");
    wire.exit(1);
    await waitFor(() => turn.settled, "the message to fail");
    expect(String(turn.failed)).toMatch(/exited/);
    expect(turn.accepted).toBe(0);
    expect(errors(events)).toHaveLength(1);
    await agent.stop(sid);
  });

  it.each(["binary", "spawn", "get_state", "setting"] as const)(
    "a Stop during %s sends nothing more, and the next message starts",
    async (stage) => {
      const binary = gate();
      const spawn = gate();
      if (stage === "binary") wire.binaryGate = binary.closed;
      if (stage === "spawn") wire.spawnGate = spawn.closed;
      if (stage === "get_state") wire.held = "get_state";
      if (stage === "setting") {
        wire.answers.get_state = agent.setting.state;
        wire.held = agent.setting.type;
      }
      const events: HarnessEvent[] = [];
      const turn = send(base(events, { modelSettings: agent.setting.settings }));
      await waitFor(
        () =>
          stage === "binary"
            ? wire.childOps.includes("resolve")
            : stage === "spawn"
              ? spawns().length === 1
              : sentOf(stage === "setting" ? agent.setting.type : "get_state").length === 1,
        `the ${stage} step`,
      );
      const sentBefore = wire.sent.length;
      await stop();
      binary.open();
      spawn.open();
      await waitFor(() => turn.settled, "the stopped start to settle");

      expect(turn.failed).toBeUndefined();
      expect(turn.accepted).toBe(0);
      expect(errors(events)).toEqual([]);
      expect(wire.sent.slice(sentBefore).filter((frame) => frame.type !== "abort")).toEqual([]);
      expect(prompts()).toEqual([]);
      // No second process, and one that came up was killed after it was up.
      expect(spawns()).toHaveLength(stage === "binary" ? 0 : 1);
      if (stage !== "binary") {
        expect(wire.childOps.lastIndexOf(`kill:${sid}`))
          .toBeGreaterThan(wire.childOps.indexOf(`spawned:${sid}`));
      }

      wire.binaryGate = undefined;
      wire.spawnGate = undefined;
      wire.held = undefined;
      wire.answers.get_state = STATE;
      const next = send(base());
      await waitFor(() => prompts().length === 1, "the prompt after a stopped start");
      endTurn();
      await waitFor(() => next.settled, "the next message to end");
      expect(next.failed).toBeUndefined();
      await agent.stop(sid);
    },
  );

  it("a Stop during a resumed start opens no fresh chat, and keeps the saved session", async () => {
    agent.bind(sid, "ses-saved", "/repo");
    wire.held = "get_state";
    const turn = send(base());
    await waitFor(() => sentOf("get_state").length === 1, "get_state");
    await stop();
    await waitFor(() => turn.settled, "the stopped start to settle");
    await tick();
    expect(turn.failed).toBeUndefined();
    expect(spawns()).toHaveLength(1);
    expect(prompts()).toEqual([]);

    wire.held = undefined;
    const next = send(base());
    await waitFor(() => prompts().length === 1, "the prompt after a stopped resume");
    expect(wire.spawnArgs).toHaveLength(2);
    expect(wire.spawnArgs[1]).toEqual(expect.arrayContaining([agent.resumeFlag, "ses-saved"]));
    endTurn();
    await waitFor(() => next.settled, "the next message to end");
    await agent.stop(sid);
  });

  it("skips the message when a cancel lands while the chat opens, and keeps the process", async () => {
    wire.held = "get_state";
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => sentOf("get_state").length === 1, "get_state");
    await agent.cancel(sid);
    answer("get_state");
    await waitFor(() => turn.settled, "the cancelled start to settle");
    await tick();
    expect(turn.failed).toBeUndefined();
    expect(turn.accepted).toBe(0);
    expect(prompts()).toEqual([]);
    expect(errors(events)).toEqual([]);
    // The chat is open all the same, so the app must learn its id or a restart loses it.
    expect(events).toContainEqual({ type: "session.providerBound", providerSessionId: "ses-1" });
    expect(events).toContainEqual({ type: "session.started" });

    wire.held = undefined;
    const next = send(base());
    await waitFor(() => prompts().length === 1, "the prompt after a cancelled start");
    expect(spawns()).toHaveLength(1);
    endTurn();
    await waitFor(() => next.settled, "the next message to end");
    expect(next.failed).toBeUndefined();
    await agent.stop(sid);
  });

  it("still opens the chat when a cancel lands while the process starts", async () => {
    const spawning = gate();
    wire.spawnGate = spawning.closed;
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => spawns().length === 1, "the spawn");
    await agent.cancel(sid);
    spawning.open();
    await waitFor(() => turn.settled, "the cancelled start to settle");
    await tick();
    expect(turn.failed).toBeUndefined();
    expect(turn.accepted).toBe(0);
    expect(prompts()).toEqual([]);
    expect(sentOf("get_state")).toHaveLength(1);
    expect(events).toContainEqual({ type: "session.providerBound", providerSessionId: "ses-1" });

    wire.spawnGate = undefined;
    const next = send(base());
    await waitFor(() => prompts().length === 1, "the prompt after a cancelled start");
    expect(spawns()).toHaveLength(1);
    endTurn();
    await waitFor(() => next.settled, "the next message to end");
    expect(next.failed).toBeUndefined();
    await agent.stop(sid);
  });

  it("starts a new process after a cancelled start whose process died", async () => {
    wire.held = "get_state";
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => sentOf("get_state").length === 1, "get_state");
    await agent.cancel(sid);
    wire.exit(1);
    await waitFor(() => turn.settled, "the cancelled start to settle");
    await tick();
    expect(turn.failed).toBeUndefined();
    expect(turn.accepted).toBe(0);
    expect(prompts()).toEqual([]);

    wire.held = undefined;
    const next = send(base());
    await waitFor(() => prompts().length === 1, "the prompt on a new process");
    expect(spawns()).toHaveLength(2);
    endTurn();
    await waitFor(() => next.settled, "the next message to end");
    expect(next.failed).toBeUndefined();
    await agent.stop(sid);
  });

  it("sends no message when a cancel lands while the turn's model is being set", async () => {
    await firstMessage();
    wire.held = "set_model";
    const events: HarnessEvent[] = [];
    const turn = send(base(events, { model: OTHER }));
    await waitFor(() => sentOf("set_model").length === 1, "set_model");
    await agent.cancel(sid);
    answer("set_model");
    await waitFor(() => turn.settled, "the cancelled message to settle");
    await tick();
    expect(turn.failed).toBeUndefined();
    expect(turn.accepted).toBe(0);
    expect(prompts()).toHaveLength(1);
    expect(errors(events)).toEqual([]);

    wire.held = undefined;
    const next = send(base([], { model: OTHER }));
    await waitFor(() => prompts().length === 2, "the prompt after the cancel");
    endTurn();
    await waitFor(() => next.settled, "the next message to end");
    expect(next.failed).toBeUndefined();
    expect(next.accepted).toBe(1);
    await agent.stop(sid);
  });

  it("a cancel with nothing running does not swallow the next message", async () => {
    await agent.cancel(sid);
    const turn = send(base());
    await waitFor(() => prompts().length === 1, "the prompt after an idle cancel");
    endTurn();
    await waitFor(() => turn.settled, "the message to end");
    expect(turn.failed).toBeUndefined();
    await agent.stop(sid);
  });

  it("fails the message when the agent dies mid-turn", async () => {
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => turn.accepted === 1, "accepted");
    wire.exit(1);
    await waitFor(() => turn.settled, "the message to fail");
    expect(String(turn.failed)).toMatch(/exited/);
    expect(errors(events)).toHaveLength(1);
    expect(events.some((event) => event.type === "message.completed")).toBe(false);
    await agent.stop(sid);
  });

  it("ends a stopped message quietly", async () => {
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => turn.accepted === 1, "accepted");
    await stop();
    await waitFor(() => turn.settled, "the stopped message to end");
    wire.exit(null);
    await tick();
    expect(turn.failed).toBeUndefined();
    expect(errors(events)).toEqual([]);
    expect(wire.childOps).toContain(`kill:${sid}`);
  });

  it("steers a running turn, and refuses a steer when no turn runs", async () => {
    const turn = send(base());
    await waitFor(() => turn.accepted === 1, "accepted");
    await agent.steer({ sessionId: sid, cwd: "/repo", model: MODEL, text: "go left", attachments: [] });
    expect(sentOf("steer").map((frame) => frame.message)).toEqual(["go left"]);
    endTurn();
    await waitFor(() => turn.settled, "the message to end");
    await expect(
      agent.steer({ sessionId: sid, cwd: "/repo", model: MODEL, text: "too late", attachments: [] }),
    ).rejects.toBeInstanceOf(TurnNotReadyError);
    expect(sentOf("steer")).toHaveLength(1);
    await agent.stop(sid);
  });

  it("refuses a steer once the agent has ended the turn, so it goes as the next message", async () => {
    const turn = send(base());
    await waitFor(() => turn.accepted === 1, "accepted");
    wire.held = "get_session_stats";
    endTurn();
    await waitFor(() => sentOf("get_session_stats").length === 1, "the stats request");
    await expect(
      agent.steer({ sessionId: sid, cwd: "/repo", model: MODEL, text: "too late", attachments: [] }),
    ).rejects.toBeInstanceOf(TurnNotReadyError);
    expect(sentOf("steer")).toEqual([]);
    answer("get_session_stats");
    await waitFor(() => turn.settled, "the message to end");
    await agent.stop(sid);
  });

  it("closes a question asked during a start that then fails", async () => {
    wire.held = "get_state";
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => sentOf("get_state").length === 1, "get_state");
    ask("ui-1");
    await waitFor(() => events.some((event) => event.type === "approval.requested"), "the approval card");
    refuse("get_state", "no such model");
    await waitFor(() => turn.settled, "the failed start to settle");
    await tick();
    expect(String(turn.failed)).toMatch(/no such model/);
    const asked = events.find((event) => event.type === "approval.requested") as { requestId: number };
    expect(events).toContainEqual({ type: "approval.resolved", requestId: asked.requestId, decision: "deny" });
  });

  it("gives a question on a retried start an id the turn has not seen", async () => {
    agent.bind(sid, "ses-saved", "/repo");
    wire.held = "get_state";
    const events: HarnessEvent[] = [];
    const turn = send(base(events));
    await waitFor(() => sentOf("get_state").length === 1, "get_state");
    ask("ui-1");
    await waitFor(() => events.some((event) => event.type === "approval.requested"), "the first card");
    refuse("get_state", "session not found");
    await waitFor(() => sentOf("get_state").length === 2, "the fresh chat's get_state");
    ask("ui-1");
    const cards = () => events.filter((event) => event.type === "approval.requested") as { requestId: number }[];
    await waitFor(() => cards().length === 2, "the second card");
    expect(cards()[1]!.requestId).not.toBe(cards()[0]!.requestId);
    await stop();
    await waitFor(() => turn.settled, "the stopped start to settle");
  });

  it("does not let a late answer to an old cancel end the next message", async () => {
    wire.held = "get_state";
    const first = send(base());
    await waitFor(() => sentOf("get_state").length === 1, "get_state");
    wire.held = "abort";
    void agent.cancel(sid);
    await waitFor(() => sentOf("abort").length === 1, "the abort");
    answer("get_state");
    await waitFor(() => first.settled, "the cancelled start to settle");

    const next = send(base());
    await waitFor(() => next.accepted === 1, "the next message to be taken");
    answer("abort");
    await tick();
    await tick();
    expect(next.settled).toBe(false);
    endTurn();
    await waitFor(() => next.settled, "the next message to end");
    expect(next.failed).toBeUndefined();
    await agent.stop(sid);
  });

  if (agent.id === "omp") {
    it("still reports a refused fast mode when a cancel lands during the request", async () => {
      await firstMessage();
      wire.held = "set_fast_mode";
      const events: HarnessEvent[] = [];
      const turn = send(base(events, { modelSettings: { fast: "true" } }));
      await waitFor(() => sentOf("set_fast_mode").length === 1, "set_fast_mode");
      void agent.cancel(sid);
      await tick();
      refuse("set_fast_mode", "Fast mode is unavailable for this model.");
      await waitFor(() => turn.settled, "the cancelled message to settle");
      expect(turn.failed).toBeUndefined();
      expect(events).toContainEqual({ type: "session.configChanged", modelSettings: { fast: "false" } });
      await agent.stop(sid);
    });
  }
});
