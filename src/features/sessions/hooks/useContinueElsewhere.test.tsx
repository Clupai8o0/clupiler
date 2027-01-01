// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { continueHost } from "../model/continueHost";
import { newSession, type Session } from "../model/session";
import { useContinueElsewhere } from "./useContinueElsewhere";

type Args = Parameters<typeof useContinueElsewhere>[0];

let root: Root;

function Tree(args: Args) {
  useContinueElsewhere(args);
  return null;
}

function setup(extra: Partial<Session> = {}) {
  const chat: Session = {
    ...newSession("codex", "/project"),
    blocks: [{ id: "first", role: "user", text: "Check tab order" }],
    busy: true,
    ...extra,
  };
  const args = {
    sessions: [chat],
    sessionsRef: { current: [chat] },
    operatorPolicyRef: { current: null },
    pendingContinue: { current: new Map() },
    continueKeys: { current: new Map<string, string>() },
    holdQueue: vi.fn(),
    releaseQueue: vi.fn(),
    localCancels: { current: new Map<string, Promise<void>>() },
    enqueueHarnessEvent: vi.fn(),
    flushHarnessEvents: vi.fn(),
    onFreshHandoff: vi.fn(async () => {}),
    onStop: vi.fn<Args["onStop"]>(),
  } satisfies Args;
  act(() => root.render(<Tree {...args} />));
  return { args, chat, host: continueHost()! };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("useContinueElsewhere", () => {
  it("keeps one hold across picks and waits for the old agent after busy clears", async () => {
    const { args, chat, host } = setup({ queueStatus: "paused" });
    let stopped!: () => void;
    args.localCancels.current.set(chat.id, new Promise<void>((resolve) => { stopped = resolve; }));

    act(() => host.continueTo(chat.id, "claude", "first", "wait"));
    const key = args.continueKeys.current.get(chat.id);
    expect(key).toBeTruthy();
    act(() => host.continueTo(chat.id, "claude", "second", "wait"));
    expect(args.holdQueue.mock.calls).toEqual([
      [chat.id, "continue", key],
      [chat.id, "continue", key],
    ]);
    expect(args.onStop).not.toHaveBeenCalled();
    expect(args.onFreshHandoff).not.toHaveBeenCalled();

    args.sessionsRef.current = [{ ...chat, busy: false }];
    await act(async () => root.render(<Tree {...args} sessions={args.sessionsRef.current} />));
    expect(args.onFreshHandoff).not.toHaveBeenCalled();
    expect(args.releaseQueue).not.toHaveBeenCalled();

    await act(async () => stopped());
    expect(args.onFreshHandoff).toHaveBeenCalledTimes(1);
    expect(args.onFreshHandoff).toHaveBeenCalledWith(chat.id, false, {
      harness: "claude",
      model: "second",
      queuePaused: true,
    });
    expect(args.releaseQueue).toHaveBeenCalledWith(chat.id, "continue", key);
    expect(args.pendingContinue.current.size).toBe(0);
    expect(args.continueKeys.current.size).toBe(0);
  });

  it("reports a failed stop and releases the hold without starting a second agent", async () => {
    const { args, chat, host } = setup();
    args.onStop.mockRejectedValueOnce(new Error("still running"));
    await act(async () => host.continueTo(chat.id, "claude", "chosen", "stop"));

    expect(args.onStop).toHaveBeenCalledWith(chat.id);
    expect(args.onFreshHandoff).not.toHaveBeenCalled();
    expect(args.enqueueHarnessEvent).toHaveBeenCalledWith(chat.id, {
      type: "status",
      text: expect.stringContaining("still running"),
    });
    expect(args.flushHarnessEvents).toHaveBeenCalledTimes(1);
    expect(args.releaseQueue).toHaveBeenCalledWith(chat.id, "continue", args.holdQueue.mock.calls[0][2]);
    expect(args.pendingContinue.current.size).toBe(0);
    expect(args.continueKeys.current.size).toBe(0);
  });

  it("blocks a non-client harness while policy is loading and unregisters on unmount", async () => {
    const { args, chat, host } = setup({ busy: false });
    expect(host.canContinue(chat.id)).toBe(true);
    expect(host.client(chat.cwd, chat.id)).toBe(true);
    await act(async () => host.continueTo(chat.id, "cursor", "chosen"));
    expect(args.holdQueue).not.toHaveBeenCalled();
    expect(args.onFreshHandoff).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(continueHost()).toBeNull();
  });
});
