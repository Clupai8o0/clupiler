// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isAsleep, resetAsleep } from "../../../integrations/harness/core/asleep";
import {
  registerHarness, resetHarnessIdlePark, sendHarnessTurn,
} from "../../../integrations/harness/core/registry";
import { resetChatOwnership } from "../../sessions/owner/chatOwnership";
import { watchChat } from "../../sessions/owner/testing/watchChat";
import type { Session } from "../../sessions/model/session";
import { canSleepChat, sleepChat, sleepHarnessOf, type SleepChatDeps } from "./sleepChat";

const stopAgent = vi.fn(async () => {});
let working: boolean;
let now: number;
let deps: SleepChatDeps;

beforeEach(() => {
  working = false;
  now = 0;
  deps = {
    harnessOf: () => "claude",
    isWorking: () => working,
    stop: vi.fn(),
    now: () => now,
    wait: async (ms) => { now += ms; },
  };
  registerHarness({
    id: "claude", live: true, stopSession: stopAgent,
    async sendTurn() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
  });
});

afterEach(() => {
  resetAsleep();
  resetChatOwnership();
  resetHarnessIdlePark();
  vi.clearAllMocks();
});

it("sleeps an idle chat without invoking the person's Stop", async () => {
  expect(canSleepChat("id", deps)).toBe(true);
  expect(await sleepChat("id", deps)).toBe("asleep");
  expect(deps.stop).not.toHaveBeenCalled();
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("id");
  expect(isAsleep("id")).toBe(true);
  expect(canSleepChat("id", deps)).toBe(false);
});

it("stops once and waits for the working state to clear", async () => {
  working = true;
  deps.wait = async (ms) => {
    expect(deps.stop).toHaveBeenCalledExactlyOnceWith("id");
    expect(stopAgent).not.toHaveBeenCalled();
    now += ms;
    working = now < 300;
  };
  expect(await sleepChat("id", deps)).toBe("asleep");
  expect(working).toBe(false);
  expect(stopAgent).toHaveBeenCalledExactlyOnceWith("id");
});

it.each([true, false])("gives up after ten seconds, even if Stop hangs (%s)", async (hangs) => {
  working = true;
  if (hangs) {
    deps.stop = () => new Promise(() => {});
  }
  expect(await sleepChat("id", deps)).toBe("still-working");
  expect(now).toBe(10_000);
  expect(stopAgent).not.toHaveBeenCalled();
  expect(isAsleep("id")).toBe(false);
});

it("leaves a different agent alone if the chat changes during Stop", async () => {
  working = true;
  deps.stop = () => {
    deps.harnessOf = () => undefined;
    working = false;
  };
  expect(await sleepChat("id", deps)).toBe("not-running");
  expect(stopAgent).not.toHaveBeenCalled();
});

it("reports work that has reached the registry before the window sees it", async () => {
  const turn = sendHarnessTurn({
    sessionId: "id", harness: "claude", model: "claude:sonnet", cwd: "/repo",
    text: "hi", runtimeMode: "supervised", onEvent: vi.fn(),
  });
  expect(await sleepChat("id", deps)).toBe("still-working");
  await turn;
  expect(stopAgent).not.toHaveBeenCalled();
});

it("leaves remote, engine, OpenCode, missing and another window's chats alone", async () => {
  working = true;
  await watchChat("view");
  for (const [id, source] of [
    ["remote", { cwdOf: () => "remote://host/project" }],
    ["engine", { isEngineChat: () => true }],
    ["shared", { harnessOf: () => "opencode" }],
    ["closed", { harnessOf: () => undefined }],
    ["view", {}],
  ] as const) {
    const other = { ...deps, ...source };
    expect(canSleepChat(id, other)).toBe(false);
    expect(await sleepChat(id, other)).toBe("not-running");
  }
  expect(deps.stop).not.toHaveBeenCalled();
  expect(stopAgent).not.toHaveBeenCalled();
});

it("offers no Sleep while a chat is moving to another agent or account, even on the same agent", () => {
  const chat = { id: "id", harness: "claude", blocks: [] } as unknown as Session;
  expect(sleepHarnessOf(chat)).toBe("claude");
  expect(sleepHarnessOf(undefined)).toBeUndefined();
  // An account switch within one agent: Stop would cancel the move and its waiting message.
  const moving = { ...chat, pendingSwitch: { from: "claude" } } as unknown as Session;
  expect(sleepHarnessOf(moving)).toBeUndefined();
  const preparing = {
    ...chat,
    blocks: [{ role: "handoff", handoff: { status: "preparing", from: "claude" } }],
  } as unknown as Session;
  expect(sleepHarnessOf(preparing)).toBeUndefined();
  const done = {
    ...chat,
    blocks: [{ role: "handoff", handoff: { status: "ready", from: "codex" } }],
  } as unknown as Session;
  expect(sleepHarnessOf(done)).toBe("claude");
});
