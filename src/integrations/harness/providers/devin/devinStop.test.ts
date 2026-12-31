import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, SendTurnInput } from "../../core/types";

// What the runtime needs from Devin: "accepted" once the prompt is out, a Stop during
// start-up or a restart that sends nothing more, and a failed message when the process dies mid-turn.

type Frame = { id?: number; method?: string; params?: Record<string, unknown> };
const wire = vi.hoisted(() => ({
  sent: [] as { id?: number; method?: string; params?: Record<string, unknown> }[],
  /** In order: "spawn:<id>" when a spawn is asked for, "spawned:<id>" when it is up, "kill:<id>". */
  childOps: [] as string[],
  spawnGate: undefined as Promise<void> | undefined,
  killGate: undefined as Promise<void> | undefined,
  /** A request left unanswered, so a test can act while the start-up waits on it. */
  held: undefined as string | undefined,
  answers: {} as Record<string, unknown>,
  line: (_line: string) => {},
  exit: (_code: number | null) => {},
}));

vi.mock("../../core/child", () => ({
  resolveDevinBinary: async () => ({ path: "/fake/devin" }),
  execChild: async () => "Credentials path: /fake/credentials.toml\n",
  readHarnessTextFile: async () => 'api_key = "fake-devin-key"\n',
  spawnChild: async (id: string) => {
    wire.childOps.push(`spawn:${id}`);
    await wire.spawnGate;
    wire.childOps.push(`spawned:${id}`);
  },
  killChild: async (id: string) => {
    wire.childOps.push(`kill:${id}`);
    await wire.killGate;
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

vi.mock("../../../../platform/tauri/fs", () => ({
  homeDir: async () => "/home/me",
}));

const agent = await import("./devin");

const MODEL = "devin:fake-model";
const ANSWERS: Record<string, unknown> = {
  initialize: { authMethods: [{ id: "devin-browser" }] },
  authenticate: {},
  "session/new": { sessionId: "S1", configOptions: [] },
  "session/load": { sessionId: "S1", configOptions: [] },
  "session/set_config_option": {},
  "session/set_mode": {},
};

/** A chat whose model and effort both differ from what the message asks for. */
const TWO_OPTIONS = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "other-model",
    options: [
      { value: "fake-model", name: "Fake Devin" },
      { value: "other-model", name: "Other" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];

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
    `timed out waiting for ${label}; sent=${JSON.stringify(wire.sent.map((m) => m.method ?? `reply:${m.id}`))}; ops=${JSON.stringify(wire.childOps)}`,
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

describe("Devin on the session runtime", () => {
  beforeEach(() => {
    wire.sent.length = 0;
    wire.childOps.length = 0;
    wire.spawnGate = undefined;
    wire.killGate = undefined;
    wire.held = undefined;
    wire.answers = { ...ANSWERS };
  });

  it("says the message was accepted once the prompt is out, before any reply", async () => {
    const accepted = vi.fn();
    const turn = agent.sendDevinTurn({ ...base("a1"), onAccepted: accepted });
    await waitFor(() => prompts().length === 1, "prompt");
    await waitFor(() => accepted.mock.calls.length > 0, "accepted");
    expect(accepted).toHaveBeenCalledOnce();
    finish(prompts()[0].id);
    await turn;
    expect(accepted).toHaveBeenCalledOnce();
    await agent.stopDevinSession("a1");
  });

  it("does not call a message accepted when Devin dies before the prompt goes out", async () => {
    const accepted = vi.fn();
    wire.held = "initialize";
    const turn = agent.sendDevinTurn({ ...base("a2"), onAccepted: accepted }).catch(() => undefined);
    await waitFor(() => wire.sent.some((frame) => frame.method === "initialize"), "initialize");
    wire.exit(1);
    await turn;
    expect(accepted).not.toHaveBeenCalled();
    expect(prompts()).toEqual([]);
    await agent.stopDevinSession("a2");
  });

  const stages = ["spawn", "initialize", "authenticate", "session/new", "session/set_mode"] as const;
  it.each(stages)(
    "kills the child and sends no message when Stop lands during %s",
    async (stage) => {
      const id = `stage-${stage}`;
      const accepted = vi.fn();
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
      const turn = agent.sendDevinTurn({ ...base(id), text: "stopped while starting", onAccepted: accepted })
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
      // Stop on the runtime: the interrupt, then the kill.
      await agent.cancelDevinTurn(id);
      await agent.stopDevinSession(id);
      wire.spawnGate = undefined;
      wire.held = undefined;
      openSpawn();
      await waitFor(() => settled, "the stopped send to settle");
      await turn;
      expect(failed).toBeUndefined();
      expect(accepted).not.toHaveBeenCalled();
      // Nothing more goes to a start that was stopped. Once a chat is open, the interrupt itself may.
      const after = wire.sent.slice(before).map((frame) => frame.method).filter(Boolean);
      expect(after.filter((method) => method !== "session/cancel")).toEqual([]);
      if (stage !== "session/set_mode") {
        expect(after).toEqual([]);
      }
      // The child is killed after it came up, not only while it was still being spawned.
      expect(wire.childOps.lastIndexOf(`kill:${id}`)).toBeGreaterThan(
        wire.childOps.lastIndexOf(`spawned:${id}`),
      );

      // The stop is spent: the next message starts as usual.
      wire.sent.length = 0;
      const next = agent.sendDevinTurn({ ...base(id), text: "after the stop" });
      await waitFor(() => prompts().length === 1, "prompt after stop");
      finish(prompts()[0].id);
      await next;
      await agent.stopDevinSession(id);
    },
  );

  it("sends nothing when Stop lands while the old process is being replaced", async () => {
    // Leaving Supervised restarts Devin: the old child is stopped first, then a new one starts.
    const first = agent.sendDevinTurn(base("r1"));
    await waitFor(() => prompts().length === 1, "the first prompt");
    finish(prompts()[0].id);
    await first;

    wire.sent.length = 0;
    wire.childOps.length = 0;
    let openKill = () => undefined as void;
    wire.killGate = new Promise<void>((resolve) => {
      openKill = resolve;
    });
    let settled = false;
    let failed: unknown;
    const accepted = vi.fn();
    const second = agent
      .sendDevinTurn({ ...base("r1"), runtimeMode: "full-access", text: "second", onAccepted: accepted })
      .catch((error) => {
        failed = error;
      })
      .finally(() => {
        settled = true;
      });
    await waitFor(() => wire.childOps.includes("kill:r1"), "the old child's kill");
    // Stop lands before the new start is recorded.
    const cancelled = agent.cancelDevinTurn("r1");
    const stopped = agent.stopDevinSession("r1");
    wire.killGate = undefined;
    openKill();
    await cancelled;
    await stopped;
    await waitFor(() => settled, "the stopped send to settle");
    await second;
    expect(failed).toBeUndefined();
    expect(accepted).not.toHaveBeenCalled();
    expect(prompts()).toEqual([]);
    // Either no new child was started, or it was killed after it came up.
    const spawned = wire.childOps.lastIndexOf("spawned:r1");
    if (spawned !== -1) {
      expect(wire.childOps.lastIndexOf("kill:r1")).toBeGreaterThan(spawned);
    }

    // The next message starts as usual.
    wire.sent.length = 0;
    const next = agent.sendDevinTurn({ ...base("r1"), runtimeMode: "full-access", text: "after the stop" });
    await waitFor(() => prompts().length === 1, "prompt after stop");
    finish(prompts()[0].id);
    await next;
    await agent.stopDevinSession("r1");
  });

  it("skips the message when a cancel lands just as the chat opens", async () => {
    // "session.started" is the last thing start-up does; a cancel there must not be reset by the turn beginning.
    const accepted = vi.fn();
    let cancelled: Promise<void> | undefined;
    const input: SendTurnInput = {
      ...base("c1"),
      onAccepted: accepted,
      onEvent: (event) => {
        if (event.type === "session.started" && !cancelled) {
          cancelled = agent.cancelDevinTurn("c1");
        }
      },
    };
    let settled = false;
    const turn = agent.sendDevinTurn(input).finally(() => {
      settled = true;
    });
    await waitFor(() => settled, "the cancelled send to settle");
    await turn;
    await cancelled;
    expect(prompts()).toEqual([]);
    expect(accepted).not.toHaveBeenCalled();

    // The cancel is spent: the next message goes out on the same process.
    const spawns = wire.childOps.filter((op) => op === "spawn:c1").length;
    const next = agent.sendDevinTurn(base("c1"));
    await waitFor(() => prompts().length === 1, "prompt after the cancel");
    finish(prompts()[0].id);
    await next;
    expect(wire.childOps.filter((op) => op === "spawn:c1").length).toBe(spawns);
    await agent.stopDevinSession("c1");
  });

  it("ends a stopped start quietly when Devin exits by itself before the kill", async () => {
    wire.held = "initialize";
    const accepted = vi.fn();
    let failed: unknown;
    const turn = agent.sendDevinTurn({ ...base("q1"), onAccepted: accepted }).catch((error) => {
      failed = error;
    });
    await waitFor(() => wire.sent.some((frame) => frame.method === "initialize"), "initialize");
    await agent.cancelDevinTurn("q1");
    // The process goes away before the runtime's kill gets there.
    wire.exit(1);
    await turn;
    expect(failed).toBeUndefined();
    expect(accepted).not.toHaveBeenCalled();
    expect(prompts()).toEqual([]);
    await agent.stopDevinSession("q1");
  });

  it("fails the message when Devin dies while its mode is being set", async () => {
    const events: HarnessEvent[] = [];
    const accepted = vi.fn();
    wire.held = "session/set_mode";
    let failed: unknown;
    const turn = agent.sendDevinTurn({ ...base("m1", events), onAccepted: accepted }).catch((error) => {
      failed = error;
    });
    await waitFor(() => wire.sent.some((frame) => frame.method === "session/set_mode"), "set_mode");
    wire.exit(1);
    await turn;
    expect(failed).toBeInstanceOf(Error);
    expect(accepted).not.toHaveBeenCalled();
    expect(prompts()).toEqual([]);
    expect(events.filter((event) => event.type === "session.error").length).toBeLessThanOrEqual(1);
    expect(events.some((event) => event.type === "message.completed")).toBe(false);
    await agent.stopDevinSession("m1");
  });

  it("sends no further setting and no message when Stop lands while a setting is applied", async () => {
    wire.answers["session/new"] = { sessionId: "S1", configOptions: TWO_OPTIONS };
    wire.answers["session/load"] = { sessionId: "S1", configOptions: TWO_OPTIONS };
    wire.held = "session/set_config_option";
    const settings = () => wire.sent.filter((frame) => frame.method === "session/set_config_option");
    let settled = false;
    let failed: unknown;
    const turn = agent
      .sendDevinTurn({ ...base("o1"), modelSettings: { effort: "high" } })
      .catch((error) => {
        failed = error;
      })
      .finally(() => {
        settled = true;
      });
    await waitFor(() => settings().length === 1, "the first setting");
    await agent.cancelDevinTurn("o1");
    await agent.stopDevinSession("o1");
    await waitFor(() => settled, "the stopped send to settle");
    await turn;
    expect(failed).toBeUndefined();
    expect(settings()).toHaveLength(1);
    expect(prompts()).toEqual([]);

    // The next message applies both settings and goes out.
    wire.held = undefined;
    wire.answers["session/set_config_option"] = { configOptions: TWO_OPTIONS };
    wire.sent.length = 0;
    const next = agent.sendDevinTurn({ ...base("o1"), modelSettings: { effort: "high" } });
    await waitFor(() => prompts().length === 1, "prompt after stop");
    expect(settings().map((frame) => frame.params?.configId)).toEqual(["model", "thought_level"]);
    finish(prompts()[0].id);
    await next;
    await agent.stopDevinSession("o1");
  });

  it("a cancel with nothing running does not swallow the next message", async () => {
    await agent.cancelDevinTurn("idle1");
    const turn = agent.sendDevinTurn(base("idle1"));
    await waitFor(() => prompts().length === 1, "prompt after an idle cancel");
    finish(prompts()[0].id);
    await turn;
    await agent.stopDevinSession("idle1");
  });

  it("fails the message when Devin dies mid-turn", async () => {
    const events: HarnessEvent[] = [];
    const turn = agent.sendDevinTurn(base("d1", events));
    let failed: unknown;
    const done = turn.catch((error) => {
      failed = error;
    });
    await waitFor(() => prompts().length === 1, "prompt");
    wire.exit(1);
    await done;
    expect(failed).toBeInstanceOf(Error);
    // One error event: the runtime reads its text, and two would show twice.
    expect(events.filter((event) => event.type === "session.error")).toHaveLength(1);
    expect(events.some((event) => event.type === "message.completed")).toBe(false);
    await agent.stopDevinSession("d1");
  });

  it("fails a compaction when Devin dies during it", async () => {
    const events: HarnessEvent[] = [];
    const first = agent.sendDevinTurn(base("k1", events));
    await waitFor(() => prompts().length === 1, "the first prompt");
    finish(prompts()[0].id);
    await first;

    let failed: unknown;
    const compacting = agent.compactDevinContext(base("k1", events)).catch((error) => {
      failed = error;
    });
    await waitFor(() => prompts().length === 2, "the /compact prompt");
    const completedBefore = events.filter((event) => event.type === "message.completed").length;
    wire.exit(1);
    await compacting;
    expect(failed).toBeInstanceOf(Error);
    expect(events.filter((event) => event.type === "session.error")).toHaveLength(1);
    expect(events.filter((event) => event.type === "message.completed")).toHaveLength(completedBefore);
    await agent.stopDevinSession("k1");
  });

  it("ends a stopped message quietly: the interrupt, then the kill", async () => {
    const events: HarnessEvent[] = [];
    const turn = agent.sendDevinTurn(base("s1", events));
    await waitFor(() => prompts().length === 1, "prompt");
    const cancelled = agent.cancelDevinTurn("s1");
    await agent.stopDevinSession("s1");
    await cancelled;
    await turn;
    expect(events.some((event) => event.type === "session.error")).toBe(false);
    expect(wire.childOps).toContain("kill:s1");
  });

  it("ends a message quietly when the process exits after Stop", async () => {
    // The kill makes the process exit; that exit is the Stop, not a crash.
    const events: HarnessEvent[] = [];
    const turn = agent.sendDevinTurn(base("s2", events));
    await waitFor(() => prompts().length === 1, "prompt");
    const exit = wire.exit;
    await agent.cancelDevinTurn("s2");
    const stopped = agent.stopDevinSession("s2");
    exit(null);
    await stopped;
    await turn;
    expect(events.some((event) => event.type === "session.error")).toBe(false);
  });
});
