// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as harness from "../../../integrations/harness";
import { newSession } from "../model/session";
import { useCompaction } from "./useCompaction";

let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const session = newSession("codex", "/project");
  const args = {
    sessionsRef: { current: [session] },
    setSessions: vi.fn(),
    turnGen: { current: new Map<string, number>() },
    enqueueHarnessEvent: vi.fn(),
    enqueueTurnEvent: vi.fn(),
    flushHarnessEvents: vi.fn(),
    queueRuntime: vi.fn(),
  };
  let actions!: ReturnType<typeof useCompaction>;
  function Tree() {
    actions = useCompaction(args);
    return null;
  }
  act(() => root.render(<Tree />));
  return { ...args, ...actions, session };
}

describe("useCompaction", () => {
  it("records an unsupported request as a notice without pausing the queue", () => {
    vi.spyOn(harness, "canCompactHarnessContext").mockReturnValue(false);
    const app = mount();
    app.session.queuedMessages = [{ id: "q", text: "next", attachments: [] }];
    app.session.queueStatus = "active";
    expect(app.onCompactContext(app.session.id)).toBe(true);
    const updated = app.sessionsRef.current[0];
    expect(updated.blocks).toMatchObject([{ role: "system", notice: "error" }]);
    expect(updated.queueStatus).toBe("active");
    expect(updated.queuedMessages).toEqual(app.session.queuedMessages);
    expect(app.queueRuntime).not.toHaveBeenCalled();
  });

  it("asks the runtime to compact only when the chat is idle", () => {
    vi.spyOn(harness, "canCompactHarnessContext").mockReturnValue(true);
    const app = mount();
    const dispatch = vi.fn(() => ({ accepted: true }));
    app.queueRuntime.mockReturnValue({ dispatch });
    app.session.busy = true;
    expect(app.onCompactContext(app.session.id)).toBe(false);
    app.session.busy = false;
    expect(app.onCompactContext(app.session.id)).toBe(true);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "compact" });
  });

  it("waits for the provider before publishing an error and flushing the transcript", async () => {
    const app = mount();
    const sink = { accepted: vi.fn(), event: vi.fn() };
    const error = { type: "session.error", message: "Cannot compact" } as const;
    let finish!: () => void;
    const terminal = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(harness, "compactHarnessContext").mockImplementation((input) => {
      input.onEvent(error);
      return terminal;
    });
    const result = app.compactTurn(app.session.id, sink);
    expect(app.enqueueHarnessEvent).not.toHaveBeenCalled();
    expect(app.sessionsRef.current[0].busy).toBe(true);
    finish();
    expect(await result).toEqual({ status: "failed", error: error.message });
    expect(sink.accepted).toHaveBeenCalledOnce();
    expect(sink.event).toHaveBeenCalledWith(error);
    expect(app.enqueueHarnessEvent).toHaveBeenCalledWith(app.session.id, error);
    expect(app.enqueueTurnEvent).not.toHaveBeenCalled();
    expect(app.flushHarnessEvents).toHaveBeenCalledOnce();
  });

  it("ignores a late event and completion after the turn generation changes", async () => {
    const app = mount();
    vi.spyOn(harness, "compactHarnessContext").mockImplementation(async (input) => {
      app.turnGen.current.set(input.sessionId, 2);
      input.onEvent({ type: "status", text: "late" });
    });
    expect(await app.compactTurn(app.session.id)).toEqual({ status: "interrupted" });
    expect(app.enqueueTurnEvent).not.toHaveBeenCalled();
    expect(app.enqueueHarnessEvent).not.toHaveBeenCalled();
    expect(app.flushHarnessEvents).not.toHaveBeenCalled();
    expect(app.setSessions).toHaveBeenCalledOnce();
  });
});
