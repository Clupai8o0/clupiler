// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import * as tauri from "@tauri-apps/api/core";
import { asleepSessions, isAsleep, markAsleep, markAwake, resetAsleep, subscribeAsleep } from "./asleep";
import * as child from "./child";
import { claudeAdapter } from "../providers/claude/claudeAdapter";
import {
  HARNESS_IDLE_PARK_MS, applyHarnessSettings, compactHarnessContext, configureHarnessIdlePark,
  forgetHarnessSession, hasWarmHarnessSession, registerHarness,
  resetHarnessIdlePark, rewindHarnessLastTurn, runHarnessTextPrompt, sendHarnessTurn,
  sleepHarnessSession, steerHarnessTurn, stopHarnessSession, watchHarnessSession,
  type HarnessAdapter,
} from "./registry";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof tauri>(),
}));

const chat = {
  sessionId: "chat", harness: "cursor" as const, cwd: "/repo", model: "cursor:auto",
  runtimeMode: "supervised" as const, onEvent: vi.fn(), text: "hello",
};

function register(extra: Partial<HarnessAdapter> = {}) {
  const stopSession = vi.fn(async () => {});
  registerHarness({
    id: chat.harness, live: true, stopSession,
    async sendTurn() {}, async steerTurn() {}, async cancelTurn() {},
    async forgetSession() {}, bindSession() {}, respondApproval() {},
    ...extra,
  });
  return stopSession;
}

afterEach(() => {
  resetHarnessIdlePark();
  resetAsleep();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("publishes only changed snapshots and stops notifying after unsubscribe", () => {
  const heard = vi.fn();
  const unsubscribe = subscribeAsleep(heard);
  markAsleep("chat");
  const first = asleepSessions();
  markAsleep("chat");
  markAwake("other");
  expect(asleepSessions()).toBe(first);
  expect(heard).toHaveBeenCalledTimes(1);
  markAwake("chat");
  expect([...first]).toEqual(["chat"]);
  expect(heard).toHaveBeenCalledTimes(2);
  unsubscribe();
  markAsleep("other");
  expect(heard).toHaveBeenCalledTimes(2);
});

it("refuses missing and offline adapters, and a queued steer", async () => {
  expect(await sleepHarnessSession("grok", "chat")).toBe(false);
  const offline = register({ live: false });
  expect(await sleepHarnessSession("cursor", "chat")).toBe(false);
  expect(offline).not.toHaveBeenCalled();
  const stop = register();
  const steer = steerHarnessTurn(chat);
  expect(await sleepHarnessSession("cursor", "chat")).toBe(false);
  await steer;
  expect(stop).not.toHaveBeenCalled();
});

it("clears the mark before each operation that can start the chat's agent", async () => {
  const seen: boolean[] = [];
  const observe = () => { seen.push(isAsleep("chat")); };
  register({
    async steerTurn() { observe(); },
    async compactContext() { observe(); },
    async rewindLastTurn() { observe(); return { submitted: false }; },
    async applySettings() { observe(); return { status: "applied" }; },
    watchSession(_, watcher) {
      watcher.turnStarted("job");
      return () => {};
    },
    async runTextPrompt() { observe(); return "ok"; },
  });
  markAsleep("chat");
  await steerHarnessTurn(chat);
  markAsleep("chat");
  await compactHarnessContext(chat);
  markAsleep("chat");
  await rewindHarnessLastTurn(chat);
  markAsleep("chat");
  await applyHarnessSettings(chat);
  markAsleep("chat");
  watchHarnessSession("cursor", "chat", {
    turnStarted: () => { observe(); return vi.fn(); }, turnEnded: vi.fn(), jobs: vi.fn(),
  })();
  markAsleep("chat");
  await runHarnessTextPrompt({ ...chat, prompt: "in this chat" });
  expect(seen).toEqual([false, false, false, false, false, false]);
});

it("keeps the mark for isolated side prompts and skipped compaction", async () => {
  register({ async runTextPrompt() { return "answer"; } });
  markAsleep("chat");
  await runHarnessTextPrompt({ harness: "cursor", cwd: "/", prompt: "side", threadId: "chat" });
  await compactHarnessContext({ ...chat, canStart: () => false });
  expect(isAsleep("chat")).toBe(true);
  await stopHarnessSession("cursor", "chat");
  expect(isAsleep("chat")).toBe(false);
});

it("keeps a new turn behind a slow stop and wakes before it runs", async () => {
  let finish!: () => void;
  const sendTurn = vi.fn(async () => { expect(isAsleep("chat")).toBe(false); });
  register({ stopSession: () => new Promise<void>((resolve) => { finish = resolve; }), sendTurn });
  const sleeping = sleepHarnessSession("cursor", "chat");
  const sending = sendHarnessTurn(chat);
  expect(await sleepHarnessSession("cursor", "chat")).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sendTurn).not.toHaveBeenCalled();
  finish();
  await Promise.all([sleeping, sending]);
  expect(sendTurn).toHaveBeenCalledOnce();
  expect(isAsleep("chat")).toBe(false);
});

it("applies tighter access to every Claude turn waiting for Sleep", async () => {
  let finish!: () => void;
  const modes: string[] = [];
  register({
    id: "claude",
    stopSession: () => new Promise<void>((resolve) => { finish = resolve; }),
    async sendTurn(input) { modes.push(input.runtimeMode); },
    async applySettings() { return { status: "applied" }; },
  });
  const sleeping = sleepHarnessSession("claude", "chat");
  const full = { ...chat, harness: "claude" as const, runtimeMode: "full-access" as const };
  const one = sendHarnessTurn(full);
  const two = sendHarnessTurn(full);
  const change = applyHarnessSettings({ ...full, runtimeMode: "supervised" });
  finish();
  await Promise.all([sleeping, one, two, change]);
  expect(modes).toEqual(["supervised", "supervised"]);
});

it("does not expand a waiting turn's own access when chat settings change", async () => {
  const modes: string[] = [];
  register({
    id: "claude",
    async sendTurn(input) { modes.push(input.runtimeMode); },
    async applySettings() { return { status: "applied" }; },
  });
  const input = { ...chat, harness: "claude" as const };
  const sending = sendHarnessTurn(input);
  await applyHarnessSettings({ ...input, runtimeMode: "full-access" });
  await sending;
  expect(modes).toEqual(["supervised"]);
});

it("does not replay old access after a newer live settings change", async () => {
  let finishStop!: () => void;
  let finishSend!: () => void;
  const modes: string[] = [];
  register({
    id: "claude",
    stopSession: () => new Promise<void>((resolve) => { finishStop = resolve; }),
    sendTurn: () => new Promise<void>((resolve) => { finishSend = resolve; }),
    async applySettings(input) {
      modes.push(input.runtimeMode);
      return { status: "applied" };
    },
  });
  const input = { ...chat, harness: "claude" as const };
  const sleeping = sleepHarnessSession("claude", "chat");
  const sending = sendHarnessTurn(input);
  const previous = applyHarnessSettings({ ...input, runtimeMode: "full-access" });
  finishStop();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await applyHarnessSettings(input);
  finishSend();
  await Promise.all([sleeping, sending, previous]);
  expect(modes.at(-1)).toBe("supervised");
});

it.each([true, false])("checks access again after a delayed rewind (operator %s)", async (operator) => {
  const modes: string[] = [];
  const invoke = vi.spyOn(tauri, "invoke").mockResolvedValue(undefined);
  vi.spyOn(tauri, "isTauri").mockReturnValue(true);
  let finish!: () => void;
  register({
    id: "codex",
    stopSession: () => new Promise<void>((resolve) => { finish = resolve; }),
    async rewindLastTurn(input) { modes.push(input.runtimeMode); return { submitted: false }; },
    async sendTurn(input) { modes.push(input.runtimeMode); },
  });
  const input = {
    ...chat, harness: "codex" as const, runtimeMode: "full-access" as const,
    appAccess: true, controlsAgents: operator,
  };
  let mode = input.runtimeMode as "full-access" | "supervised";
  const sleep = sleepHarnessSession("codex", chat.sessionId);
  const rewind = rewindHarnessLastTurn(input, () => mode);
  mode = "supervised";
  finish();
  await Promise.all([sleep, rewind]);
  await sendHarnessTurn(input, () => mode);
  expect(modes).toEqual(["supervised", "supervised"]);
  expect(invoke).toHaveBeenCalledWith("control_authorize_turn", expect.objectContaining({ appAccess: operator }));
});

it("withdraws default app access if Codex permissions tighten during authorization", async () => {
  const sendTurn = vi.fn(async () => {});
  const input = { ...chat, harness: "codex" as const, runtimeMode: "full-access" as const, appAccess: true };
  register({ id: "codex", sendTurn });
  vi.spyOn(tauri, "isTauri").mockReturnValue(true);
  const invoke = vi.spyOn(tauri, "invoke").mockImplementation(async (command) => {
    if (command === "control_authorize_turn") {
      await applyHarnessSettings({ ...input, runtimeMode: "supervised" });
    }
    return undefined;
  });
  const sent = sendHarnessTurn(input);
  await expect(sent).rejects.toThrow("Access changed");
  expect(sendTurn).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("control_turn_finished", { sessionId: chat.sessionId });
});

it("leaves the previous reply alone if Stop cancels an edit during Sleep", async () => {
  let finish!: () => void;
  const rewindLastTurn = vi.fn(async () => ({ submitted: false }));
  register({
    id: "codex", rewindLastTurn,
    stopSession: () => new Promise<void>((resolve) => { finish = resolve; }),
  });
  let valid = true;
  const sleep = sleepHarnessSession("codex", chat.sessionId);
  const rewind = rewindHarnessLastTurn({ ...chat, harness: "codex", canStart: () => valid });
  valid = false;
  finish();
  await sleep;
  await expect(rewind).rejects.toThrow("cancelled");
  expect(rewindLastTurn).not.toHaveBeenCalled();
  expect(isAsleep("chat")).toBe(true);
});

it("cannot put back the mark after the chat was forgotten during a stop", async () => {
  let finish!: () => void;
  register({ stopSession: () => new Promise<void>((resolve) => { finish = resolve; }) });
  const sleeping = sleepHarnessSession("cursor", "chat");
  await forgetHarnessSession("cursor", "chat");
  finish();
  await sleeping;
  expect(isAsleep("chat")).toBe(false);
});

it.each([
  { name: "Stop", stop: stopHarnessSession },
  { name: "Forget", stop: forgetHarnessSession },
])("does not park a late reply after $name", async ({ stop }) => {
  vi.useFakeTimers();
  let finish!: () => void;
  register({ sendTurn: () => new Promise<void>((resolve) => { finish = resolve; }) });
  const sending = sendHarnessTurn(chat);
  await vi.advanceTimersByTimeAsync(0);
  await stop(chat.harness, chat.sessionId);
  finish();
  await sending;
  await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
  expect(isAsleep("chat")).toBe(false);
});

it("does not assume an unconfirmed exit succeeded after the process id expires", async () => {
  vi.useFakeTimers();
  const stop = register({ id: "antigravity" });
  await sendHarnessTurn({ ...chat, harness: "antigravity" });
  vi.spyOn(child, "stopAndWaitForSessionExit").mockImplementationOnce(async (_, kill) => {
    await kill();
    throw new Error("Child exit was not confirmed");
  });
  await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS * 2);
  expect(stop).toHaveBeenCalledOnce();
  expect(isAsleep("chat")).toBe(false);
});

it("keeps a rejected stop available for retry", async () => {
  const stop = register();
  await sendHarnessTurn(chat);
  stop.mockRejectedValueOnce(new Error("stop rejected"));
  await expect(sleepHarnessSession("cursor", "chat")).rejects.toThrow("stop rejected");
  expect(isAsleep("chat")).toBe(false);
  expect(hasWarmHarnessSession("cursor", "chat")).toBe(true);
  expect(await sleepHarnessSession("cursor", "chat")).toBe(true);
  expect(stop).toHaveBeenCalledTimes(2);
});

it("waits before retrying a failed automatic stop even at a zero idle limit", async () => {
  vi.useFakeTimers();
  const stop = register();
  stop.mockRejectedValueOnce(new Error("not yet"));
  configureHarnessIdlePark({ limit: () => 0, keep: () => false });
  await sendHarnessTurn(chat);
  await vi.advanceTimersByTimeAsync(100);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(isAsleep("chat")).toBe(false);
  await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(isAsleep("chat")).toBe(true);
});

it("a stuck stop cannot hold a send forever or kill its replacement", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const sendTurn = vi.fn(async () => {});
  register({ stopSession: () => new Promise<void>((resolve) => { finish = resolve; }), sendTurn });
  const failed = vi.fn();
  const sleeping = sleepHarnessSession("cursor", "chat").catch(failed);
  const sending = expect(sendHarnessTurn(chat)).rejects.toThrow("still stopping");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(failed).toHaveBeenCalledOnce();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(await sleepHarnessSession("cursor", "chat")).toBe(false);
  finish();
  await Promise.all([sleeping, sending]);
  await sendHarnessTurn(chat);
  expect(sendTurn).toHaveBeenCalledOnce();
  expect(isAsleep("chat")).toBe(false);
});

it("keeps an asleep Claude chat marked when changing settings for the next send", async () => {
  registerHarness(claudeAdapter);
  markAsleep("chat");
  await applyHarnessSettings({ ...chat, harness: "claude" });
  expect(isAsleep("chat")).toBe(true);
});

it("leaves the engine's automatic stop alone without waiting for a desktop exit", async () => {
  vi.useFakeTimers();
  vi.spyOn(child, "hasHeadlessChildBackend").mockReturnValue(true);
  const confirm = vi.spyOn(child, "stopAndWaitForSessionExit");
  const stop = register();
  await sendHarnessTurn(chat);
  await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
  expect(stop).toHaveBeenCalledExactlyOnceWith("chat");
  expect(confirm).not.toHaveBeenCalled();
  expect(isAsleep("chat")).toBe(false);
});

it("tries the engine's idle stop again after a rejection", async () => {
  vi.useFakeTimers();
  vi.spyOn(child, "hasHeadlessChildBackend").mockReturnValue(true);
  const stop = register();
  stop.mockRejectedValueOnce(new Error("not yet"));
  await sendHarnessTurn(chat);
  await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS * 2);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(isAsleep("chat")).toBe(false);
});

it("does not sleep through an in-chat text prompt or a settings restart", async () => {
  const stop = register({
    async runTextPrompt() { return "answer"; },
    async applySettings() { return { status: "applied" }; },
  });
  const text = runHarnessTextPrompt({ ...chat, prompt: "hello" });
  expect(await sleepHarnessSession("cursor", "chat")).toBe(false);
  await text;
  const changing = applyHarnessSettings(chat);
  expect(await sleepHarnessSession("cursor", "chat")).toBe(false);
  await changing;
  expect(stop).not.toHaveBeenCalled();
  expect(hasWarmHarnessSession("cursor", "chat")).toBe(true);
});

it("waits for an aborted prompt to leave the chat's agent", async () => {
  const controller = new AbortController();
  let finish!: (text: string) => void;
  const stop = register({
    runTextPrompt: () => new Promise<string>((resolve) => { finish = resolve; }),
  });
  const prompt = runHarnessTextPrompt({ ...chat, prompt: "hello", signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await expect(prompt).rejects.toThrow("cancelled");
  const slept = await sleepHarnessSession("cursor", "chat");
  finish("done");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(slept).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(await sleepHarnessSession("cursor", "chat")).toBe(true);
});

it("waits for a live settings change even after the turn ends", async () => {
  let finish!: () => void;
  const stop = register({
    applySettings: async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { status: "applied" };
    },
  });
  const turn = sendHarnessTurn(chat);
  const applying = applyHarnessSettings(chat);
  await turn;
  const slept = await sleepHarnessSession("cursor", "chat");
  finish();
  await applying;
  expect(slept).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(await sleepHarnessSession("cursor", "chat")).toBe(true);
});

it("does not show a sleeping process for OpenCode's shared service", async () => {
  vi.useFakeTimers();
  const stop = register({ id: "opencode" });
  await sendHarnessTurn({ ...chat, harness: "opencode" });
  await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
  expect(stop).toHaveBeenCalledOnce();
  expect(isAsleep("chat")).toBe(false);
});
