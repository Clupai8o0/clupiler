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
