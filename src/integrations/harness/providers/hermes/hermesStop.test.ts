import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, SendTurnInput } from "../../core/types";

// What the runtime needs from Hermes: "accepted" once the prompt is out, a Stop during
// start-up that sends nothing more, and a failed message when the process dies mid-turn.

type Frame = { id?: number; method?: string; params?: Record<string, unknown> };
const wire = vi.hoisted(() => ({
  sent: [] as { id?: number; method?: string; params?: Record<string, unknown> }[],
  /** In order: "spawn:<id>" when a spawn is asked for, "spawned:<id>" when it is up, "kill:<id>". */
  childOps: [] as string[],
  spawnGate: undefined as Promise<void> | undefined,
  /** A request left unanswered, so a test can act while the start-up waits on it. */
  held: undefined as string | undefined,
  answers: {} as Record<string, unknown>,
  line: (_line: string) => {},
  exit: (_code: number | null) => {},
}));

vi.mock("../../core/child", () => ({
  resolveHermesBinary: async () => ({ path: "/fake/hermes" }),
  spawnChild: async (id: string) => {
    wire.childOps.push(`spawn:${id}`);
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
    const method = frame.method;
    if (method && frame.id != null && method in wire.answers && wire.held !== method) {
      queueMicrotask(() =>
        wire.line(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: wire.answers[method] })),
      );
    }
  },
}));

const agent = await import("./hermes");

const MODEL = "hermes:fake-model";
const ANSWERS: Record<string, unknown> = {
  initialize: {},
  "session/new": { sessionId: "S1", models: { currentModelId: "fake-model", availableModels: [] } },
  "session/set_model": {},
  "session/set_mode": {},
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const prompts = () => wire.sent.filter((frame) => frame.method === "session/prompt");
const finish = (id?: number) =>
  wire.line(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
const waitFor = async (pred: () => boolean, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await tick();
  }
  throw new Error(
    `timed out waiting for ${label}; sent=${JSON.stringify(wire.sent.map((m) => m.method ?? `reply:${m.id}`))}`,
  );
};

function base(sessionId: string, events: HarnessEvent[] = []): SendTurnInput {
  return {
    sessionId,
    cwd: "/repo",
    model: MODEL,
    runtimeMode: "supervised",
    text: "hey",
    attachments: [],
    onEvent: (event) => events.push(event),
  };
}

describe("Hermes on the session runtime", () => {
  beforeEach(() => {
    wire.sent.length = 0;
    wire.childOps.length = 0;
    wire.spawnGate = undefined;
    wire.held = undefined;
    wire.answers = { ...ANSWERS };
  });

  it("says the message was accepted once the prompt is out, before any reply", async () => {
    const accepted = vi.fn();
    const turn = agent.sendHermesTurn({ ...base("a1"), onAccepted: accepted });
    await waitFor(() => prompts().length === 1, "prompt");
    await waitFor(() => accepted.mock.calls.length > 0, "accepted");
    expect(accepted).toHaveBeenCalledOnce();
    finish(prompts()[0].id);
    await turn;
    expect(accepted).toHaveBeenCalledOnce();
    await agent.stopHermesSession("a1");
  });

  it("does not call a message accepted when Hermes dies before the prompt goes out", async () => {
    const accepted = vi.fn();
    wire.held = "initialize";
    const turn = agent.sendHermesTurn({ ...base("a2"), onAccepted: accepted }).catch(() => undefined);
    await waitFor(() => wire.sent.some((frame) => frame.method === "initialize"), "initialize");
    wire.exit(1);
    await turn;
    expect(accepted).not.toHaveBeenCalled();
    expect(prompts()).toEqual([]);
    await agent.stopHermesSession("a2");
  });

  const stages = ["spawn", "initialize", "session/new"] as const;
  it.each(stages)(
    "kills the child and sends nothing more when Stop lands during %s",
    async (stage) => {
      const id = `stage-${stage}`;
      let openSpawn = () => undefined as void;
      if (stage === "spawn") {
        wire.spawnGate = new Promise<void>((resolve) => {
          openSpawn = resolve;
        });
      } else {
        wire.held = stage;
      }
      let settled = false;
      let failed: unknown;
      const turn = agent.sendHermesTurn({ ...base(id), text: "stopped while starting" })
        .catch((error) => {
          failed = error;
        })
        .finally(() => {
          settled = true;
        });
      if (stage === "spawn") {
        await waitFor(() => wire.childOps.includes(`spawn:${id}`), "spawn");
      } else {
        await waitFor(() => wire.sent.some((frame) => frame.method === stage), stage);
      }
      const before = wire.sent.length;
      // Stop on the runtime: the interrupt, then the kill, with no chat open yet.
      await agent.cancelHermesTurn(id);
      await agent.stopHermesSession(id);
      wire.spawnGate = undefined;
      wire.held = undefined;
      openSpawn();
      await waitFor(() => settled, "the stopped send to settle");
      await turn;
      expect(failed).toBeUndefined();
      // Nothing more goes to a start that was stopped, and its child is killed after it came up,
      // not only while it was still being spawned.
      expect(wire.sent.slice(before).map((frame) => frame.method).filter(Boolean)).toEqual([]);
      expect(wire.childOps.lastIndexOf(`kill:${id}`)).toBeGreaterThan(
        wire.childOps.lastIndexOf(`spawned:${id}`),
      );

      // The stop is spent: the next message starts as usual.
      wire.sent.length = 0;
      const next = agent.sendHermesTurn({ ...base(id), text: "after the stop" });
      await waitFor(() => prompts().length === 1, "prompt after stop");
      finish(prompts()[0].id);
      await next;
      await agent.stopHermesSession(id);
    },
  );

  it("a cancel with nothing running does not swallow the next message", async () => {
    await agent.cancelHermesTurn("idle1");
    const turn = agent.sendHermesTurn(base("idle1"));
    await waitFor(() => prompts().length === 1, "prompt after an idle cancel");
    finish(prompts()[0].id);
    await turn;
    await agent.stopHermesSession("idle1");
  });

  it("fails the message when Hermes dies mid-turn", async () => {
    const events: HarnessEvent[] = [];
    const turn = agent.sendHermesTurn(base("d1", events));
    let failed: unknown;
    const done = turn.catch((error) => {
      failed = error;
    });
    await waitFor(() => prompts().length === 1, "prompt");
    wire.exit(1);
    await done;
    expect(failed).toBeInstanceOf(Error);
    expect(events.filter((event) => event.type === "session.error").length).toBeLessThanOrEqual(1);
    await agent.stopHermesSession("d1");
  });

  it("ends a stopped message quietly: the interrupt, then the kill", async () => {
    const events: HarnessEvent[] = [];
    const turn = agent.sendHermesTurn(base("s1", events));
    await waitFor(() => prompts().length === 1, "prompt");
    const cancelled = agent.cancelHermesTurn("s1");
    await agent.stopHermesSession("s1");
    await cancelled;
    await turn;
    expect(events.some((event) => event.type === "session.error")).toBe(false);
    expect(wire.childOps).toContain("kill:s1");
  });

  it("sends a message mid-turn as a second prompt, and the first keeps running", async () => {
    let settled = false;
    const turn = agent.sendHermesTurn(base("steer1")).finally(() => {
      settled = true;
    });
    await waitFor(() => prompts().length === 1, "the first prompt");
    const steer = agent.steerHermesTurn({
      sessionId: "steer1",
      cwd: "/repo",
      model: MODEL,
      text: "also do this",
      attachments: [],
    });
    await waitFor(() => prompts().length === 2, "the steer prompt");
    finish(prompts()[1].id);
    await steer;
    await tick();
    expect(settled).toBe(false);
    finish(prompts()[0].id);
    await turn;
    await agent.stopHermesSession("steer1");
  });
});
