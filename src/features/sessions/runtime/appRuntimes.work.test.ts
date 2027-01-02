// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedMessage, Session } from "../model/session";
import { newSession } from "../model/session";
import {
  disposeRuntime,
  ensureRuntime,
  resetRuntimes,
  runtimeWorks,
  runtimeWorksUnattended,
  subscribeRuntimeWork,
  workingRuntimeIds,
  type AppTurnHooks,
} from "./appRuntimes";
import type { PortTurnResult } from "./runtimeTypes";

const message = (id: string, text = id): QueuedMessage => ({ id, text, attachments: [] });

function codexSession(extra: Partial<Session> = {}): Session {
  return { ...newSession("codex", "/project"), ...extra };
}

function hooks() {
  const turns: { finish: (result: PortTurnResult) => void }[] = [];
  const value: AppTurnHooks = {
    startTurn: () =>
      new Promise((resolve) => {
        turns.push({ finish: resolve });
      }),
    steerTurn: async () => undefined,
    cancelTurn: async () => undefined,
    killTurn: async () => undefined,
    respondApproval: () => undefined,
    respondQuestion: () => undefined,
    changed: () => undefined,
  };
  return { value, turns };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  localStorage.clear();
  resetRuntimes();
});
afterEach(() => {
  resetRuntimes();
});

describe("which runtimes still work", () => {
  it("counts a chat only while its turn runs, and tells when that changes", async () => {
    const session = codexSession();
    const h = hooks();
    const changed = vi.fn();
    const stop = subscribeRuntimeWork(changed);
    const runtime = ensureRuntime(session, () => h.value);
    // An idle runtime holds nothing: another window may run the chat.
    expect(workingRuntimeIds()).toEqual([]);
    changed.mockClear();

    runtime.dispatch({ type: "send", message: message("m1"), mode: "queue" });
    await flush();
    expect(workingRuntimeIds()).toEqual([session.id]);
    expect(changed).toHaveBeenCalled();
    changed.mockClear();

    h.turns[0].finish({ status: "completed", at: Date.now() } as PortTurnResult);
    await flush();
    expect(workingRuntimeIds()).toEqual([]);
    expect(changed).toHaveBeenCalled();
    stop();
  });

  it("counts a Stop the agent has not confirmed: its process may still go", () => {
    const runtime = ensureRuntime(codexSession(), () => hooks().value);
    const idle = runtime.snapshot();
    expect(runtimeWorks(idle)).toBe(false);
    expect(runtimeWorks({ ...idle, stopUnconfirmed: true })).toBe(true);
  });

  it("does not count a queue whose next message is open for editing as unattended work", () => {
    const runtime = ensureRuntime(codexSession(), () => hooks().value);
    const idle = runtime.snapshot();
    const queued = { ...idle, queue: [message("m1"), message("m2")] };
    expect(runtimeWorksUnattended(queued)).toBe(true);
    expect(runtimeWorksUnattended({ ...queued, editingId: "m1" })).toBe(false);
    expect(runtimeWorks({ ...queued, editingId: "m1" })).toBe(true);
    // Editing a later message does not stop the first from going out.
    expect(runtimeWorksUnattended({ ...queued, editingId: "m2" })).toBe(true);
  });

  it("does not count a Stop the agent never confirmed as unattended work", () => {
    const runtime = ensureRuntime(codexSession(), () => hooks().value);
    const idle = runtime.snapshot();
    // A kill that failed stays unconfirmed for good: the Mac must still sleep.
    const stuck = { ...idle, stopUnconfirmed: true };
    expect(runtimeWorksUnattended(stuck)).toBe(false);
    expect(runtimeWorksUnattended({ ...stuck, queue: [message("m1")] })).toBe(false);
    expect(runtimeWorks(stuck)).toBe(true);
    // A new turn or a background job beside it still counts.
    expect(runtimeWorksUnattended({ ...stuck, phase: "running" as const })).toBe(true);
    expect(runtimeWorksUnattended({ ...stuck, jobs: [{ id: "j1" } as never] })).toBe(true);
  });

  it("does not count a turn that waits for the person's answer as unattended work", () => {
    const runtime = ensureRuntime(codexSession(), () => hooks().value);
    const busy = { ...runtime.snapshot(), phase: "running" as const };
    const asked = { ...busy, requests: [{ status: "pending" } as never] };
    expect(runtimeWorksUnattended(busy)).toBe(true);
    expect(runtimeWorksUnattended(asked)).toBe(false);
    expect(runtimeWorksUnattended({ ...busy, requests: [{ status: "answered" } as never] })).toBe(true);
    expect(runtimeWorks(asked)).toBe(true);
    // The queue cannot go before the answer does.
    expect(runtimeWorksUnattended({ ...asked, queue: [message("m1")] })).toBe(false);
    // A background job keeps going without the answer.
    expect(runtimeWorksUnattended({ ...asked, jobs: [{ id: "j1" } as never] })).toBe(true);
  });

  it("tells when a runtime is dropped", async () => {
    const session = codexSession();
    const h = hooks();
    ensureRuntime(session, () => h.value);
    const changed = vi.fn();
    const stop = subscribeRuntimeWork(changed);
    await disposeRuntime(session.id, false);
    expect(changed).toHaveBeenCalled();
    stop();
  });
});
