// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { asleepSessions, isAsleep, resetAsleep, subscribeAsleep } from "./asleep";
import {
  HARNESS_IDLE_PARK_MS,
  configureHarnessIdlePark,
  enforceHarnessIdleLimit,
  forgetHarnessSession,
  registerHarness,
  resetHarnessIdlePark,
  sendHarnessTurn,
  sleepHarnessSession,
  stopHarnessSession,
  type HarnessAdapter,
} from "./registry";
import type { SendTurnInput, SteerTurnInput } from "./types";

function stub(id: "cursor" | "codex", extra: Partial<HarnessAdapter> = {}): HarnessAdapter {
  return {
    id,
    live: true,
    async sendTurn(_input: SendTurnInput) {},
    async steerTurn(_input: SteerTurnInput) {},
    async cancelTurn() {},
    respondApproval() {},
    async stopSession() {},
    async forgetSession() {},
    bindSession() {},
    ...extra,
  };
}

function turn(harness: "cursor" | "codex", sessionId: string) {
  return sendHarnessTurn({
    harness,
    sessionId,
    cwd: "/tmp",
    model: `${harness}:model`,
    text: "hi",
    runtimeMode: "supervised",
    onEvent: () => undefined,
  });
}

afterEach(() => {
  resetHarnessIdlePark();
  resetAsleep();
  vi.useRealTimers();
});

describe("putting a chat to sleep", () => {
  it("stops an idle chat's agent and marks the chat asleep", async () => {
    const stopSession = vi.fn(async () => undefined);
    registerHarness(stub("cursor", { stopSession }));
    await turn("cursor", "s1");
    const heard = vi.fn();
    const stopHearing = subscribeAsleep(heard);
    const before = asleepSessions();

    expect(await sleepHarnessSession("cursor", "s1")).toBe(true);

    expect(stopSession).toHaveBeenCalledExactlyOnceWith("s1");
    expect(isAsleep("s1")).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    // A new set each change, the same one between changes, so a view can compare them.
    expect(asleepSessions()).not.toBe(before);
    expect(asleepSessions()).toBe(asleepSessions());
    expect([...asleepSessions()]).toEqual(["s1"]);
    stopHearing();
  });

  it("does not stop the three-minute timer's work twice: a sleeping chat is not stopped again", async () => {
    vi.useFakeTimers();
    const stopSession = vi.fn(async () => undefined);
    registerHarness(stub("cursor", { stopSession }));
    await turn("cursor", "s1");
    await sleepHarnessSession("cursor", "s1");
    await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS * 2);
    expect(stopSession).toHaveBeenCalledTimes(1);
  });

  it("refuses a chat with work going, and leaves it alone", async () => {
    const stopSession = vi.fn(async () => undefined);
    registerHarness(stub("codex", { stopSession, hasLiveWork: () => true }));
    await turn("codex", "busy");
    expect(await sleepHarnessSession("codex", "busy")).toBe(false);
    expect(stopSession).not.toHaveBeenCalled();
    expect(isAsleep("busy")).toBe(false);
  });

  it("refuses a chat whose turn has not finished", async () => {
    let finish!: () => void;
    const stopSession = vi.fn(async () => undefined);
    registerHarness(
      stub("cursor", {
        stopSession,
        sendTurn: () => new Promise<void>((done) => (finish = done)),
      }),
    );
    const running = turn("cursor", "mid");
    await Promise.resolve();
    expect(await sleepHarnessSession("cursor", "mid")).toBe(false);
    expect(stopSession).not.toHaveBeenCalled();
    finish();
    await running;
  });

  it("leaves no mark when the agent could not be stopped", async () => {
    registerHarness(
      stub("cursor", {
        stopSession: async () => {
          throw new Error("will not stop");
        },
      }),
    );
    await turn("cursor", "stuck");
    await expect(sleepHarnessSession("cursor", "stuck")).rejects.toThrow("will not stop");
    expect(isAsleep("stuck")).toBe(false);
  });

  it("wakes the chat with its next message, before the agent is asked", async () => {
    const seen: boolean[] = [];
    registerHarness(
      stub("cursor", {
        async sendTurn(input: SendTurnInput) {
          seen.push(isAsleep(input.sessionId));
        },
      }),
    );
    await turn("cursor", "s1");
    await sleepHarnessSession("cursor", "s1");
    const heard = vi.fn();
    const stopHearing = subscribeAsleep(heard);
    await turn("cursor", "s1");
    expect(seen).toEqual([false, false]);
    expect(isAsleep("s1")).toBe(false);
    expect(heard).toHaveBeenCalledTimes(1);
    stopHearing();
  });

  it("marks a chat the three-minute rule stopped", async () => {
    vi.useFakeTimers();
    registerHarness(stub("cursor"));
    await turn("cursor", "quiet");
    expect(isAsleep("quiet")).toBe(false);
    await vi.advanceTimersByTimeAsync(HARNESS_IDLE_PARK_MS);
    expect(isAsleep("quiet")).toBe(true);
  });

  it("marks a chat stopped early because too many sat idle", async () => {
    vi.useFakeTimers();
    registerHarness(stub("cursor"));
    await turn("cursor", "extra");
    configureHarnessIdlePark({ limit: () => 0, keep: () => false });
    enforceHarnessIdleLimit();
    await vi.advanceTimersByTimeAsync(0);
    expect(isAsleep("extra")).toBe(true);
  });

  it("leaves no mark after a plain stop", async () => {
    registerHarness(stub("cursor"));
    await turn("cursor", "stopped");
    await stopHarnessSession("cursor", "stopped");
    expect(isAsleep("stopped")).toBe(false);
  });

  it("drops the mark when the chat is removed", async () => {
    registerHarness(stub("cursor"));
    await turn("cursor", "gone");
    await sleepHarnessSession("cursor", "gone");
    await forgetHarnessSession("cursor", "gone");
    expect(isAsleep("gone")).toBe(false);
    expect(asleepSessions().size).toBe(0);
  });
});
