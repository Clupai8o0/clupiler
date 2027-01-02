// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubmissionAcceptance } from "../../../app/model/submissionAcceptance";
import * as harness from "../../../integrations/harness";
import { pendingPhoneSend } from "../../mobile/model/phoneRequest";
import * as mono from "../../monos/model/mono";
import { clearHarnessModels, resetHarnessModelOverlays } from "../model/models";
import { newSession } from "../model/session";
import { ensureRuntime, resetRuntimes, type AppTurnHooks } from "./appRuntimes";
import type { Submit, SubmitOptions } from "./chatTurns";
import { useTurnHooks } from "./useTurnHooks";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  resetRuntimes();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const session = newSession("codex", "/project");
  const runtimeHooksRef = { current: null as AppTurnHooks | null };
  const args = {
    sessionsRef: { current: [session] },
    setSessions: vi.fn(),
    runtimeHooksRef,
    runtimeSubmitOptions: { current: new Map<string, SubmitOptions>() },
    runtimeFailedRequest: { current: new Map<string, string>() },
    turnsToFinish: { current: new Map<string, string>() },
    runtimeStartAccepted: { current: new Map<string, SubmissionAcceptance>() },
    runtimeSyncSendId: { current: "request" },
    outgoingStops: { current: new Map<string, Promise<void>>() },
    moveHolds: { current: new Set<string>() },
    movingChats: { current: new Set<string>() },
    postHandbackRef: { current: vi.fn() },
    activeSessionIdRef: { current: session.id },
    compactTurn: vi.fn(),
    submitSession: vi.fn<Submit>().mockReturnValue(true),
    userTurnCards: vi.fn(),
    flushHarnessEvents: vi.fn(),
    cancelLocalTurn: vi.fn(),
    releaseMovedRuntime: vi.fn(),
    applyLiveSettings: vi.fn(),
    enqueueHarnessEvent: vi.fn(),
    late: () => ({ nudgeWorkspace: vi.fn(), nudgeOpenEditors: vi.fn(), trackSessionEdits: vi.fn() }),
  };
  let hooks!: AppTurnHooks;
  function Tree() {
    useTurnHooks(args);
    hooks = runtimeHooksRef.current!;
    return null;
  }
  const render = () => act(() => root.render(<Tree />));
  render();
  // What the hook had published by the end of the newest render, before
  // any effect ran.
  return { ...args, hooks, session, render, duringRender: () => hooks };
}

const request = { id: "request", text: "hello", attachments: [] };
const sink = { accepted: vi.fn(), event: vi.fn() };

describe("useTurnHooks", () => {
  it("rechecks a relayed app request after the window lost its in-memory options", async () => {
    const app = mount();
    const appTarget = { cwd: "/project", supervisedMcp: true };
    app.submitSession.mockReturnValue(false);
    await app.hooks.startTurn(app.session.id, { ...request, appTarget }, sink);
    expect(app.submitSession.mock.calls[0][3]).toMatchObject({ appTarget, appRequestId: request.id });
  });

  it("drops a Stop left for a message the app never sent before it starts the next one", async () => {
    const app = mount();
    const order: string[] = [];
    const forget = vi.spyOn(harness, "forgetHarnessEarlyStop").mockImplementation(() => {
      order.push("forget");
    });
    app.submitSession.mockImplementation(() => {
      order.push("submit");
      return false;
    });
    await app.hooks.startTurn(app.session.id, request, sink);
    expect(forget).toHaveBeenCalledWith("codex", app.session.id);
    expect(order).toEqual(["forget", "submit"]);
  });

  it("shares the actual acceptance while a phone submission waits for its project", async () => {
    const app = mount();
    const id = app.session.id;
    app.runtimeSubmitOptions.current.set(request.id, { appRequestId: request.id });
    app.submitSession.mockReturnValue(Promise.resolve(false));
    const started = app.hooks.startTurn(id, request, sink);
    await expect(pendingPhoneSend(id, request.id)).resolves.toBe(false);
    await started;
    expect(pendingPhoneSend(id, request.id)).toBeUndefined();
  });

  it("recovers a phone receipt from a restored queue row on a turn start or a steer", async () => {
    const app = mount();
    const row = { ...request, id: "mobile-643a31" };
    const result = app.hooks.startTurn(app.session.id, row, sink);
    const options = app.submitSession.mock.calls[0][3]!;
    options.onSettled!({ status: "completed", text: "" });
    await result;
    expect(options.appRequestId).toBe(row.id);
    vi.spyOn(harness, "canSteerHarness").mockReturnValue(true);
    vi.spyOn(harness, "steerHarnessTurn").mockResolvedValue(undefined);
    await app.hooks.steerTurn(app.session.id, row, {
      preparing: vi.fn(), beginDelivery: () => true, waiting: () => true,
    });
    expect(app.sessionsRef.current[0].blocks).toMatchObject([{ appRequestId: row.id }]);
  });

  it("keeps a follow-up for its own turn when the chat's OpenCode model has gone", async () => {
    const app = mount();
    Object.assign(app.session, { harness: "opencode", model: "opencode:clupiler-runpod/Qwen" });
    vi.spyOn(harness, "canSteerHarness").mockReturnValue(true);
    const steer = vi.spyOn(harness, "steerHarnessTurn").mockResolvedValue(undefined);
    const guard = { preparing: vi.fn(), beginDelivery: () => true, waiting: () => true };
    clearHarnessModels("opencode");
    try {
      await expect(app.hooks.steerTurn(app.session.id, request, guard)).rejects.toThrow("The chat's model is gone");
      await expect(app.hooks.steerTurn(app.session.id, { ...request, guidance: true }, guard))
        .rejects.toThrow("This agent's model is no longer available");
    } finally {
      resetHarnessModelOverlays();
    }
    expect(steer).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps a phone request id after a steer, with a Mono bubble %s", async (bubble) => {
    const app = mount();
    vi.spyOn(harness, "canSteerHarness").mockReturnValue(true);
    vi.spyOn(harness, "steerHarnessTurn").mockResolvedValue(undefined);
    vi.spyOn(mono, "isMonoSession").mockReturnValue(bubble);
    if (bubble) {
      app.session.blocks.push({ id: request.id, role: "user", text: request.text });
    }
    app.runtimeSubmitOptions.current.set(request.id, { appRequestId: request.id, followsUp: true });
    await app.hooks.steerTurn(app.session.id, request, {
      preparing: vi.fn(), beginDelivery: () => true, waiting: () => true,
    });
    expect(app.sessionsRef.current[0].blocks).toMatchObject([{ appRequestId: request.id, text: request.text }]);
  });

  it("publishes callbacks during render and answers through the current harness", async () => {
    const app = mount();
    const approval = vi.spyOn(harness, "respondHarnessApproval").mockReturnValue(undefined);
    const question = vi.spyOn(harness, "respondHarnessQuestion").mockResolvedValue(false);
    const { id } = app.session;
    app.sessionsRef.current = [{ ...app.session, harness: "claude" }];
    app.render();
    const next = app.duringRender();
    expect(next).not.toBe(app.hooks);
    expect(next.compactTurn).toBe(app.compactTurn);
    next.respondApproval(id, 5, "deny");
    expect(approval).toHaveBeenCalledWith("claude", id, 5, "deny");
    const reply = { kind: "skipped" } as const;
    expect(await next.respondQuestion(id, 6, reply)).toBe(false);
    expect(question).toHaveBeenCalledWith("claude", id, 6, reply);
  });

  it("keeps retry options after a refused start but drops the stale draft and callback", async () => {
    const app = mount();
    const { id } = app.session;
    app.runtimeSubmitOptions.current.set(request.id, {
      draftBlockId: "draft", onSettled: vi.fn(), refreshTitle: true,
    });
    app.submitSession.mockReturnValue(false);
    const result = await app.hooks.startTurn(id, request, sink);
    expect(result.status).toBe("failed");
    expect(app.runtimeStartAccepted.current.get(request.id)).toBe(false);
    expect(app.runtimeFailedRequest.current.get(id)).toBe(request.id);
    expect(app.runtimeSubmitOptions.current.get(request.id)).toMatchObject({
      draftBlockId: undefined, onSettled: undefined, refreshTitle: true,
    });
    expect(app.turnsToFinish.current.has(id)).toBe(false);
  });

  it("reuses a visible Mono bubble and preserves the next turn when cancellation settles late", async () => {
    const app = mount();
    const { id } = app.session;
    vi.spyOn(mono, "isMonoSession").mockReturnValue(true);
    app.session.blocks.push({ id: request.id, role: "user", text: request.text });
    const onSettled = vi.fn();
    app.runtimeSubmitOptions.current.set(request.id, { onSettled });
    const result = app.hooks.startTurn(id, request, sink);
    const options = app.submitSession.mock.calls[0][3]!;
    expect(options.monoBubble).toEqual({ ...request, blockId: request.id });
    expect(options.runtimeTurn).toBe(sink);
    expect(app.turnsToFinish.current.get(id)).toBe(request.id);
    app.turnsToFinish.current.set(id, "next");
    options.onSettled!({ status: "cancelled", text: "" });
    expect(await result).toEqual({ status: "interrupted" });
    expect(onSettled).toHaveBeenCalledOnce();
    expect(app.turnsToFinish.current.get(id)).toBe("next");
  });

  it("interrupts only the outgoing agent after a provider change", async () => {
    const app = mount();
    const cancel = vi.spyOn(harness, "cancelHarnessTurn").mockResolvedValue(undefined);
    await app.hooks.cancelTurn(app.session.id, undefined, "claude");
    expect(cancel).toHaveBeenCalledExactlyOnceWith("claude", app.session.id);
    expect(app.cancelLocalTurn).not.toHaveBeenCalled();
    expect(app.setSessions).not.toHaveBeenCalled();
  });

  it("records the compaction interruption once when the runtime starts stopping", () => {
    const app = mount();
    const runtime = ensureRuntime(app.session, () => ({ ...app.hooks, watchSession: undefined }));
    const before = { ...runtime.snapshot(), phase: "running", compacting: true } as const;
    const stopping = { ...before, phase: "stopping" } as const;
    app.hooks.changed(app.session.id, stopping, before);
    const updated = app.sessionsRef.current[0];
    expect(updated.blocks).toMatchObject([{ text: "Compaction interrupted" }]);
    expect(updated.busy).toBe(true);
    expect(updated.turnReady).toBe(false);
    app.hooks.changed(app.session.id, stopping, stopping);
    expect(app.sessionsRef.current[0]).toBe(updated);
  });
});
