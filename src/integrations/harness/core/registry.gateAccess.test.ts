// @vitest-environment happy-dom
// A chat can wait many seconds for a start place. Access narrowed during that
// wait must not start the agent with the wider access the message was sent with.
import { afterEach, expect, it, vi } from "vitest";
import * as tauri from "@tauri-apps/api/core";
import { gate } from "./childStarts";
import { StartCancelled } from "./startGate";
import {
  applyHarnessSettings, registerHarness, resetHarnessIdlePark, sendHarnessTurn,
  type HarnessAdapter,
} from "./registry";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof tauri>(),
}));

const chat = {
  sessionId: "chat", harness: "codex" as const, cwd: "/repo", model: "codex:default",
  runtimeMode: "full-access" as const, onEvent: vi.fn(), text: "hello",
};

let free: Array<() => void> = [];

/** Takes every start place, as three other chats starting would. */
function fillPlaces() {
  for (const key of ["one", "two", "three"]) {
    void gate.run(key, () => new Promise<number>((resolve) => {
      free.push(() => {
        resolve(1);
        queueMicrotask(() => gate.ready(key));
      });
    }));
  }
}

function register(started: () => void, key = (id: string) => id) {
  const adapter: HarnessAdapter = {
    id: chat.harness, live: true,
    async sendTurn(input) {
      await gate.run(key(input.sessionId), async () => {
        started();
        queueMicrotask(() => gate.ready(key(input.sessionId)));
        return 1;
      });
    },
    async applySettings() { return { status: "applied" }; },
    async stopSession() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  };
  registerHarness(adapter);
}

afterEach(async () => {
  for (const key of gate.waiting()) {
    gate.cancel(key);
  }
  free.forEach((go) => go());
  free = [];
  await new Promise((resolve) => setTimeout(resolve, 0));
  resetHarnessIdlePark();
  vi.restoreAllMocks();
});

it("fails a start that is still waiting for its place when access is narrowed", async () => {
  fillPlaces();
  const started = vi.fn();
  register(started);
  const turn = sendHarnessTurn(chat);
  const failed = expect(turn).rejects.toThrow("Access changed. Send the message again.");
  await vi.waitFor(() => expect(gate.waiting()).toContain("chat"));

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });

  await failed;
  expect(started).not.toHaveBeenCalled();
  expect(gate.waiting()).not.toContain("chat");
});

it("fails the waiting start of a chat whose process key carries a suffix", async () => {
  fillPlaces();
  const started = vi.fn();
  register(started, (id) => `${id}#1`);
  const turn = sendHarnessTurn(chat);
  const failed = expect(turn).rejects.toThrow("Access changed. Send the message again.");
  await vi.waitFor(() => expect(gate.waiting()).toContain("chat#1"));

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });

  await failed;
  expect(started).not.toHaveBeenCalled();
});

// Every agent already ends a stopped start cleanly: no second try without the saved
// conversation, no "did not start" wording. A refusal reaches them as that same stop.
it("reaches the agent as a stopped start, and still tells the person why", async () => {
  fillPlaces();
  const results: unknown[] = [];
  let seen: unknown;
  registerHarness({
    id: chat.harness, live: true,
    async sendTurn(input) {
      try {
        await gate.run(input.sessionId, async () => 1);
      } catch (error) {
        seen = error;
        input.onTurnResult?.({ status: "interrupted" });
      }
    },
    async applySettings() { return { status: "applied" }; },
    async stopSession() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  const turn = sendHarnessTurn({ ...chat, onTurnResult: (result) => results.push(result) });
  const failed = expect(turn).rejects.toThrow("Access changed. Send the message again.");
  await vi.waitFor(() => expect(gate.waiting()).toContain("chat"));

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });

  await failed;
  expect(seen).toBeInstanceOf(StartCancelled);
  expect(results).toEqual([
    { status: "failed", error: "Access changed. Send the message again." },
  ]);
});

/** An agent that looks for its program before it asks for a start place. */
function registerSlowFinder(started: () => void) {
  let found!: () => void;
  const finding = new Promise<void>((resolve) => { found = resolve; });
  const sendTurn = vi.fn(async (input: { sessionId: string; onAccepted?: () => void }) => {
    await finding;
    await gate.run(input.sessionId, async () => {
      started();
      queueMicrotask(() => gate.ready(input.sessionId));
      return 1;
    });
    input.onAccepted?.();
  });
  registerHarness({
    id: chat.harness, live: true, sendTurn,
    async stopSession() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  return { found, sendTurn };
}

it("turns away a start that asks for its place after access was narrowed", async () => {
  const started = vi.fn();
  const agent = registerSlowFinder(started);
  const turn = sendHarnessTurn(chat);
  const failed = expect(turn).rejects.toThrow("Access changed. Send the message again.");
  await vi.waitFor(() => expect(agent.sendTurn).toHaveBeenCalledOnce());

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });
  agent.found();

  await failed;
  expect(started).not.toHaveBeenCalled();

  // The message sent again starts as usual.
  await sendHarnessTurn({ ...chat, runtimeMode: "supervised" });
  expect(started).toHaveBeenCalledOnce();
});

it("lets a turn go on when its agent needed no start", async () => {
  let end!: () => void;
  const sendTurn = vi.fn(() => new Promise<void>((resolve) => { end = resolve; }));
  registerHarness({
    id: chat.harness, live: true, sendTurn,
    async stopSession() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  const turn = sendHarnessTurn(chat);
  await vi.waitFor(() => expect(sendTurn).toHaveBeenCalledOnce());

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });
  end();

  await expect(turn).resolves.toBeUndefined();
});

it("keeps a turn that finished though a later helper of its agent was turned away", async () => {
  const results: unknown[] = [];
  let go!: () => void;
  const waiting = new Promise<void>((resolve) => { go = resolve; });
  const sendTurn = vi.fn(async (input: { sessionId: string; onTurnResult?: (result: { status: "completed" }) => void }) => {
    await waiting;
    await gate.run(`${input.sessionId}#1`, async () => 1).catch(() => undefined);
    input.onTurnResult?.({ status: "completed" });
  });
  registerHarness({
    id: chat.harness, live: true, sendTurn,
    async stopSession() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
  const turn = sendHarnessTurn({ ...chat, onTurnResult: (result) => results.push(result) });
  await vi.waitFor(() => expect(sendTurn).toHaveBeenCalledOnce());

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });
  go();

  await expect(turn).resolves.toBeUndefined();
  expect(results).toEqual([{ status: "completed" }]);
});

it("keeps a waiting start when access is unchanged or widened", async () => {
  fillPlaces();
  const started = vi.fn();
  register(started);
  const turn = sendHarnessTurn({ ...chat, runtimeMode: "supervised" });
  await vi.waitFor(() => expect(gate.waiting()).toContain("chat"));

  await applyHarnessSettings({ ...chat, runtimeMode: "supervised" });
  await applyHarnessSettings({ ...chat, runtimeMode: "full-access" });
  expect(gate.waiting()).toContain("chat");

  free.forEach((go) => go());
  free = [];
  await turn;
  expect(started).toHaveBeenCalledTimes(1);
});

it("leaves another chat's waiting start alone", async () => {
  fillPlaces();
  const started = vi.fn();
  register(started);
  const turn = sendHarnessTurn(chat);
  await vi.waitFor(() => expect(gate.waiting()).toContain("chat"));

  await applyHarnessSettings({ ...chat, sessionId: "other", runtimeMode: "supervised" });
  expect(gate.waiting()).toContain("chat");

  free.forEach((go) => go());
  free = [];
  await turn;
  expect(started).toHaveBeenCalledTimes(1);
});

// Codex reads "the caller watches the result" as "the caller owns the wait after Stop".
// A handoff watches nothing, so it must keep the agent's own stop.
it("gives the agent no result watcher when the caller has none", async () => {
  const sendTurn = vi.fn(async (_input: { onTurnResult?: unknown }) => {});
  registerHarness({
    id: chat.harness, live: true, sendTurn,
    async stopSession() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });

  await sendHarnessTurn(chat);
  await sendHarnessTurn({ ...chat, onTurnResult: () => {} });

  expect(sendTurn.mock.calls[0]![0].onTurnResult).toBeUndefined();
  expect(sendTurn.mock.calls[1]![0].onTurnResult).toBeTypeOf("function");
});
