import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, SendTurnInput } from "../../core/types";

// What the runtime needs from DeepSeek: "accepted" once the prompt is out, a Stop during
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
  resolveDeepSeekBinary: async () => ({ path: "/fake/deepseek" }),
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

const agent = await import("./deepseek");

const MODEL = "deepseek:d/flash";
const MODEL_OPTIONS = [
  { id: "model", currentValue: '["d","flash"]', options: [{ value: '["d","flash"]', name: "Flash" }] },
];
const ANSWERS: Record<string, unknown> = {
  initialize: {},
  "session/new": { sessionId: "S1", configOptions: MODEL_OPTIONS },
  "session/set_config_option": { configOptions: MODEL_OPTIONS },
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

describe("DeepSeek on the session runtime", () => {
  beforeEach(() => {
    wire.sent.length = 0;
    wire.childOps.length = 0;
    wire.spawnGate = undefined;
    wire.held = undefined;
    wire.answers = { ...ANSWERS };
  });

  it("says the message was accepted once the prompt is out, before any reply", async () => {
    const accepted = vi.fn();
    const turn = agent.sendDeepSeekTurn({ ...base("a1"), onAccepted: accepted });
    await waitFor(() => prompts().length === 1, "prompt");
    await waitFor(() => accepted.mock.calls.length > 0, "accepted");
    expect(accepted).toHaveBeenCalledOnce();
    finish(prompts()[0].id);
    await turn;
    expect(accepted).toHaveBeenCalledOnce();
    await agent.stopDeepSeekSession("a1");
  });

  it("does not call a message accepted when DeepSeek dies before the prompt goes out", async () => {
    const accepted = vi.fn();
    wire.held = "initialize";
    const turn = agent.sendDeepSeekTurn({ ...base("a2"), onAccepted: accepted }).catch(() => undefined);
    await waitFor(() => wire.sent.some((frame) => frame.method === "initialize"), "initialize");
    wire.exit(1);
    await turn;
    expect(accepted).not.toHaveBeenCalled();
    expect(prompts()).toEqual([]);
    await agent.stopDeepSeekSession("a2");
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
      const turn = agent.sendDeepSeekTurn({ ...base(id), text: "stopped while starting" })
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
      await agent.cancelDeepSeekTurn(id);
      await agent.stopDeepSeekSession(id);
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
      const next = agent.sendDeepSeekTurn({ ...base(id), text: "after the stop" });
      await waitFor(() => prompts().length === 1, "prompt after stop");
      finish(prompts()[0].id);
      await next;
      await agent.stopDeepSeekSession(id);
    },
  );

  it("a cancel with nothing running does not swallow the next message", async () => {
    await agent.cancelDeepSeekTurn("idle1");
    const turn = agent.sendDeepSeekTurn(base("idle1"));
    await waitFor(() => prompts().length === 1, "prompt after an idle cancel");
    finish(prompts()[0].id);
    await turn;
    await agent.stopDeepSeekSession("idle1");
  });

  it("fails the message when DeepSeek dies mid-turn", async () => {
    const events: HarnessEvent[] = [];
    const turn = agent.sendDeepSeekTurn(base("d1", events));
    let failed: unknown;
    const done = turn.catch((error) => {
      failed = error;
    });
    await waitFor(() => prompts().length === 1, "prompt");
    wire.exit(1);
    await done;
    expect(failed).toBeInstanceOf(Error);
    expect(events.filter((event) => event.type === "session.error").length).toBeLessThanOrEqual(1);
    await agent.stopDeepSeekSession("d1");
  });

  it("ends a stopped message quietly: the interrupt, then the kill", async () => {
    const events: HarnessEvent[] = [];
    const turn = agent.sendDeepSeekTurn(base("s1", events));
    await waitFor(() => prompts().length === 1, "prompt");
    const cancelled = agent.cancelDeepSeekTurn("s1");
    await agent.stopDeepSeekSession("s1");
    await cancelled;
    await turn;
    expect(events.some((event) => event.type === "session.error")).toBe(false);
    expect(wire.childOps).toContain("kill:s1");
  });
});
