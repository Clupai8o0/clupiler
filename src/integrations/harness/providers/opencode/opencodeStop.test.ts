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
    if (pathname.endsWith("/message") && input.method === "GET") {
      return { status: 200, body: "[]" };
    }
    if (pathname.endsWith("/abort") && deafAbort) {
      return new Promise(() => undefined);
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
  openCodeStamp: async () => "first",
  openHarnessSse: async () => {
    await hold("events");
  },
  resolveOpenCodeBinary: async () => ({ path: "/fake/opencode" }),
  spawnChild,
  unwatchChild: () => undefined,
  watchChild: (_id: string, stdout: (line: string) => void) => {
    onStdout = stdout;
  },
  watchSse: () => undefined,
}));

const { __openCodeTestReset, cancelOpenCodeTurn, sendOpenCodeTurn, stopOpenCodeSession } =
  await import("./opencode");

const CHAT = "opencode-stop";
const prompts = () =>
  harnessHttp.mock.calls.filter(([input]) => input.url.includes("/prompt_async")).length;

function send(events: HarnessEvent[], onAccepted = vi.fn()) {
  const outcome = sendOpenCodeTurn({
    sessionId: CHAT,
    cwd: "/repo",
    model: "opencode:fake/fake-model",
    runtimeMode: "supervised",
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
  onStdout = undefined;
  spawnChild.mockClear();
  killChild.mockClear();
  closeHarnessSse.mockClear();
  harnessHttp.mockClear();
  __openCodeTestReset();
});

afterEach(async () => {
  held?.gate.open();
  held = undefined;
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
