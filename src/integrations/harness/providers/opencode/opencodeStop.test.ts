// Stop on the runtime is "cancel, then kill". These tests hold OpenCode's
// start-up at each stage and check a Stop there sends nothing afterwards, and
// that a server which never answers the abort is still killed promptly.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HarnessEvent } from "../../core/types";

type Gate = { promise: Promise<void>; open: () => void };
function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const STAGES = ["version", "spawn", "ready", "session", "events"] as const;
type Stage = (typeof STAGES)[number];

/** The stage held shut, if any, and whether start-up has reached it. */
let held: { stage: Stage; gate: Gate; reached: boolean } | undefined;
/** An abort that is never answered. */
let deafAbort = false;
let onStdout: ((line: string) => void) | undefined;
/** How long the server takes to answer an abort. */
let abortDelayMs = 0;
/** Holds the next permission change (PATCH) and the next provider check. */
let patchGate: Gate | undefined;
let stampGate: Gate | undefined;
let stampHeld = false;
let onSse: ((data: string) => void) | undefined;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const idle = () =>
  onSse?.(
    JSON.stringify({
      type: "session.status",
      properties: { sessionID: "session_1", status: { type: "idle" } },
    }),
  );

async function hold(stage: Stage): Promise<void> {
  if (held?.stage !== stage) return;
  held.reached = true;
  await held.gate.promise;
}

const spawnChild = vi.fn(async () => {
  await hold("spawn");
  if (held?.stage === "ready") {
    // Spawned, but the listening line never comes.
    held.reached = true;
    return;
  }
  onStdout?.("opencode server listening on http://127.0.0.1:4096");
});
const killChild = vi.fn(async (_id: string) => undefined);
const closeHarnessSse = vi.fn(async (_id: string) => undefined);
const harnessHttp = vi.fn(
  async (input: { url: string; method: string }): Promise<{ status: number; body: string }> => {
    const { pathname } = new URL(input.url);
    if (pathname === "/session" && input.method === "POST") {
      await hold("session");
      return { status: 200, body: JSON.stringify({ id: "session_1" }) };
    }
    if (pathname === "/session/session_1" && input.method === "GET") {
      return { status: 200, body: JSON.stringify({ id: "session_1" }) };
    }
    if (pathname === "/session/session_1" && input.method === "PATCH") {
      await patchGate?.promise;
      return { status: 200, body: JSON.stringify({ id: "session_1" }) };
    }
    if (pathname.endsWith("/message") && input.method === "GET") {
      return { status: 200, body: "[]" };
    }
    if (pathname.endsWith("/abort") && deafAbort) {
      return new Promise(() => undefined);
    }
    if (pathname.endsWith("/abort") && abortDelayMs > 0) {
      await pause(abortDelayMs);
    }
    return { status: 204, body: "" };
  },
);

vi.mock("../../core/child", () => ({
  closeHarnessSse,
  execChild: async () => {
    await hold("version");
    return "opencode 1.19.6";
  },
  freeHarnessPort: async () => 4096,
  harnessHttp,
  killChild,
  openCodeStamp: async () => {
    if (stampGate) {
      stampHeld = true;
      await stampGate.promise;
    }
    return "first";
  },
  openHarnessSse: async () => {
    await hold("events");
  },
  resolveOpenCodeBinary: async () => ({ path: "/fake/opencode" }),
  spawnChild,
  unwatchChild: () => undefined,
  watchChild: (_id: string, stdout: (line: string) => void) => {
    onStdout = stdout;
  },
  watchSse: (_id: string, data: (line: string) => void) => {
    onSse = data;
  },
}));

const { __openCodeTestReset, cancelOpenCodeTurn, sendOpenCodeTurn, stopOpenCodeSession } =
  await import("./opencode");

const CHAT = "opencode-stop";
const prompts = () =>
  harnessHttp.mock.calls.filter(([input]) => input.url.includes("/prompt_async")).length;
const patches = () =>
  harnessHttp.mock.calls.filter(([input]) => input.method === "PATCH").length;

function send(
  events: HarnessEvent[],
  onAccepted = vi.fn(),
  runtimeMode: "supervised" | "full-access" = "supervised",
) {
  const outcome = sendOpenCodeTurn({
    sessionId: CHAT,
    cwd: "/repo",
    model: "opencode:fake/fake-model",
    runtimeMode,
    text: "hello",
    attachments: [],
    onAccepted,
    onEvent: (event) => events.push(event),
  }).then(
    () => "resolved" as const,
    (error: unknown) => error,
  );
  return { outcome, onAccepted };
}

async function until(check: () => boolean, label: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Settles with "pending" if the promise has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "pending"> {
  return Promise.race([
    promise,
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms)),
  ]);
}

beforeEach(() => {
  held = undefined;
  deafAbort = false;
  abortDelayMs = 0;
  patchGate = undefined;
  stampGate = undefined;
  stampHeld = false;
  onSse = undefined;
  onStdout = undefined;
  spawnChild.mockClear();
  killChild.mockClear();
  closeHarnessSse.mockClear();
  harnessHttp.mockClear();
  __openCodeTestReset();
});

afterEach(async () => {
  held?.gate.open();
  patchGate?.open();
  stampGate?.open();
  held = undefined;
  patchGate = undefined;
  stampGate = undefined;
  abortDelayMs = 0;
  deafAbort = false;
  await stopOpenCodeSession(CHAT);
  __openCodeTestReset();
});

it.each(STAGES)(
  "sends no prompt when cancel and then stop land during %s",
  async (stage) => {
    held = { stage, gate: gate(), reached: false };
    const events: HarnessEvent[] = [];
    const { outcome, onAccepted } = send(events);
    await until(() => held!.reached, `start-up to reach ${stage}`);

    // The runtime's Stop: cancel first, the kill once cancel has settled.
    await cancelOpenCodeTurn(CHAT);
    await stopOpenCodeSession(CHAT);
    expect(killChild).toHaveBeenCalledWith(CHAT);
    held.gate.open();

    // The send ends quietly and soon: not after the 30 s start-up wait.
    expect(await within(outcome, 1500)).toBe("resolved");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(prompts()).toBe(0);
    expect(onAccepted).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === "session.error")).toEqual([]);

    // The chat is not poisoned: the next message starts a server and goes out.
    held = undefined;
    const spawnsBefore = spawnChild.mock.calls.length;
    const next = send([]);
    await until(() => prompts() === 1, "the next prompt");
    expect(spawnChild.mock.calls.length).toBe(spawnsBefore + 1);
    expect(next.onAccepted).toHaveBeenCalledOnce();
    await cancelOpenCodeTurn(CHAT);
    expect(await within(next.outcome, 1500)).toBe("resolved");
  },
);

it.each(["version", "session", "events"] as const)(
  "a stopped start held in %s does not tear down the next message's server",
  async (stage) => {
    const first = { stage, gate: gate(), reached: false };
    held = first;
    const stopped = send([]);
    await until(() => first.reached, `start-up to reach ${stage}`);
    await cancelOpenCodeTurn(CHAT);
    await stopOpenCodeSession(CHAT);
    const killsAfterStop = killChild.mock.calls.length;

    // The next message arrives while the stopped start is still unwinding.
    held = undefined;
    const next = send([]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    first.gate.open();
    await until(() => prompts() === 1, "the next prompt");
    expect(await within(stopped.outcome, 1500)).toBe("resolved");
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Only the next message went out, and its server and turn are untouched.
    expect(prompts()).toBe(1);
    expect(stopped.onAccepted).not.toHaveBeenCalled();
    expect(next.onAccepted).toHaveBeenCalledOnce();
    expect(await within(next.outcome, 100)).toBe("pending");
    const lateKills = killChild.mock.calls.length - killsAfterStop;
    const spawnsForNext = spawnChild.mock.calls.length - (stage === "version" ? 0 : 1);
    // A kill may clear the stopped start's own leftovers, but never after the
    // next message's server was spawned.
    expect(spawnsForNext).toBe(1);
    expect(lateKills).toBeLessThanOrEqual(1);
    expect(Math.max(...killChild.mock.invocationCallOrder)).toBeLessThan(
      Math.max(...spawnChild.mock.invocationCallOrder),
    );
    await cancelOpenCodeTurn(CHAT);
    expect(await within(next.outcome, 1500)).toBe("resolved");
  },
);

it("a stop marks every start in flight for the chat, not only the newest", async () => {
  const first = { stage: "session" as const, gate: gate(), reached: false };
  held = first;
  const one = send([]);
  await until(() => first.reached, "the first start to reach the session call");
  const two = send([]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await cancelOpenCodeTurn(CHAT);
  await stopOpenCodeSession(CHAT);
  first.gate.open();
  expect(await within(one.outcome, 1500)).toBe("resolved");
  expect(await within(two.outcome, 1500)).toBe("resolved");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(prompts()).toBe(0);
  expect(one.onAccepted).not.toHaveBeenCalled();
  expect(two.onAccepted).not.toHaveBeenCalled();
});

it("sends no prompt when only the stop lands during start-up", async () => {
  held = { stage: "session", gate: gate(), reached: false };
  const events: HarnessEvent[] = [];
  const { outcome, onAccepted } = send(events);
  await until(() => held!.reached, "start-up to reach the session call");
  await stopOpenCodeSession(CHAT);
  held.gate.open();
  expect(await within(outcome, 1500)).not.toBe("pending");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(prompts()).toBe(0);
  expect(onAccepted).not.toHaveBeenCalled();
});

it("kills the server promptly when the abort is never answered", async () => {
  const events: HarnessEvent[] = [];
  const { outcome } = send(events);
  await until(() => prompts() === 1, "the prompt");
  deafAbort = true;

  // Cancel hangs on the abort; the runtime's fallback then asks for the kill.
  void cancelOpenCodeTurn(CHAT).catch(() => undefined);
  const stopped = stopOpenCodeSession(CHAT).then(() => "stopped" as const);
  expect(await within(stopped, 2500)).toBe("stopped");
  expect(killChild).toHaveBeenCalledWith(CHAT);
  expect(await within(outcome, 1500)).toBe("resolved");
});

it("still aborts the turn before the kill when the server answers", async () => {
  const events: HarnessEvent[] = [];
  const { outcome } = send(events);
  await until(() => prompts() === 1, "the prompt");
  await stopOpenCodeSession(CHAT);
  const calls = harnessHttp.mock.calls.map(([input]) => new URL(input.url).pathname);
  expect(calls).toContain("/session/session_1/abort");
  expect(killChild).toHaveBeenCalledWith(CHAT);
  expect(await within(outcome, 1500)).toBe("resolved");
});

it("a stop still waiting on its abort does not take the next message's server", async () => {
  const first = send([]);
  await until(() => prompts() === 1, "the first prompt");
  abortDelayMs = 150;
  await cancelOpenCodeTurn(CHAT);

  // Stop ends the turn at once; its kill comes only after the abort.
  const stop = stopOpenCodeSession(CHAT);
  expect(await within(first.outcome, 100)).toBe("resolved");
  const next = send([]);
  await stop;
  await until(() => prompts() === 2, "the next prompt");
  await pause(50);

  expect(next.onAccepted).toHaveBeenCalledOnce();
  expect(await within(next.outcome, 100)).toBe("pending");
  expect(spawnChild).toHaveBeenCalledTimes(2);
  expect(Math.max(...killChild.mock.invocationCallOrder)).toBeLessThan(
    Math.max(...spawnChild.mock.invocationCallOrder),
  );
  await cancelOpenCodeTurn(CHAT);
});

it("a plain cancel waits for the abort, so the old turn cannot end the next one", async () => {
  const first = send([]);
  await until(() => prompts() === 1, "the first prompt");
  abortDelayMs = 400;
  const cancelled = cancelOpenCodeTurn(CHAT).then(() => "cancelled" as const);
  expect(await within(cancelled, 300)).toBe("pending");
  expect(await within(cancelled, 1000)).toBe("cancelled");
  expect(await within(first.outcome, 500)).toBe("resolved");
  expect(killChild).not.toHaveBeenCalled();
});

it("a cancel during the provider check keeps the warm server", async () => {
  const first = send([]);
  await until(() => prompts() === 1, "the first prompt");
  idle();
  expect(await within(first.outcome, 1000)).toBe("resolved");

  stampGate = gate();
  const second = send([]);
  await until(() => stampHeld, "the provider check");
  await cancelOpenCodeTurn(CHAT);
  stampGate.open();
  stampGate = undefined;
  expect(await within(second.outcome, 1000)).toBe("resolved");
  expect(second.onAccepted).not.toHaveBeenCalled();
  expect(killChild).not.toHaveBeenCalled();

  const third = send([]);
  await until(() => prompts() === 2, "the next prompt");
  expect(spawnChild).toHaveBeenCalledOnce();
  expect(third.onAccepted).toHaveBeenCalledOnce();
  // The cancelled message must not leave an "ended" mark for this one.
  expect(await within(third.outcome, 200)).toBe("pending");
  await cancelOpenCodeTurn(CHAT);
});

it("a cancelled switch to full access is undone by the next supervised message", async () => {
  const first = send([]);
  await until(() => prompts() === 1, "the first prompt");
  idle();
  expect(await within(first.outcome, 1000)).toBe("resolved");

  patchGate = gate();
  const second = send([], vi.fn(), "full-access");
  await until(() => patches() === 1, "the permission change");
  await cancelOpenCodeTurn(CHAT);
  patchGate.open();
  patchGate = undefined;
  expect(await within(second.outcome, 1000)).toBe("resolved");
  expect(second.onAccepted).not.toHaveBeenCalled();

  // The server now allows everything; a supervised message must turn it back.
  const third = send([]);
  await until(() => prompts() === 2, "the supervised prompt");
  expect(patches()).toBe(2);
  expect(await within(third.outcome, 200)).toBe("pending");
  const lastPatch = harnessHttp.mock.calls.filter(([input]) => input.method === "PATCH").at(-1)!;
  const promptOrder = harnessHttp.mock.invocationCallOrder[
    harnessHttp.mock.calls.findLastIndex(([input]) => input.url.includes("/prompt_async"))
  ];
  const patchOrder = harnessHttp.mock.invocationCallOrder[harnessHttp.mock.calls.lastIndexOf(lastPatch)];
  expect(patchOrder).toBeLessThan(promptOrder);
  await cancelOpenCodeTurn(CHAT);
});
