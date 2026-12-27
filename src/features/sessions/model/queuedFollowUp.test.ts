import { describe, expect, it, vi } from "vitest";
import { TurnNotReadyError } from "../../../integrations/harness/core/types";
import { deliverQueuedFollowUp } from "./queuedFollowUp";
import { dequeueQueuedMessage } from "./messageQueue";
import { newSession, type Session } from "./session";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function delivery() {
  let session: Session = {
    ...newSession("codex", "/tmp"),
    busy: true,
    turnReady: true,
    queueStatus: "active",
    queuedMessages: [
      { id: "first", text: "Use TypeScript", attachments: [] },
      { id: "second", text: "Also add a README", attachments: [] },
    ],
  };
  let currentTurn = true;
  const message = session.queuedMessages![0];
  const options = {
    message,
    current: () => session,
    isCurrentTurn: () => currentTurn,
    prepare: vi.fn(async () => message.text),
    steer: vi.fn(async (_text: string) => {}),
    delivered: vi.fn(() => {
      session = dequeueQueuedMessage(session, message.id);
    }),
    deferred: vi.fn(() => {
      session = { ...session, turnReady: false };
    }),
    failed: vi.fn((error: string) => {
      session = {
        ...session,
        queueStatus: "paused",
        queuedMessages: session.queuedMessages?.map((entry) =>
          entry.id === message.id ? { ...entry, error } : entry,
        ),
      };
    }),
  };
  return {
    options,
    session: () => session,
    patch: (patch: Partial<Session>) => {
      session = { ...session, ...patch };
    },
    stop: () => {
      currentTurn = false;
      session = { ...session, busy: false };
    },
  };
}

describe("pending Mono follow-up delivery", () => {
  it("keeps an explicitly selected window message until it is accepted, even when its turn ends first", async () => {
    const d = delivery();
    const [first, second] = d.session().queuedMessages!;
    d.patch({ queueStatus: "paused", turnReady: false, sendingQueuedMessageId: first.id, queuedMessages: [second, first] });
    const answer = deferred<void>();
    d.options.steer.mockReturnValueOnce(answer.promise);
    const sending = deliverQueuedFollowUp({ ...d.options, selected: true });
    await vi.waitFor(() => expect(d.options.steer).toHaveBeenCalledOnce());
    expect(d.options.steer).toHaveBeenCalledTimes(1);
    expect(d.session().queuedMessages).toEqual([second, first]);
    d.stop();
    answer.resolve();
    expect(await sending).toBe(true);
    expect(d.session().queuedMessages).toEqual([second]);
    expect(d.session().queueStatus).toBe("paused");
  });

  it("leaves a rejected window message available for retry", async () => {
    const d = delivery();
    d.patch({ sendingQueuedMessageId: d.options.message.id });
    d.options.steer.mockRejectedValueOnce(new Error("Refused"));
    expect(await deliverQueuedFollowUp({ ...d.options, selected: true })).toBe(false);
    expect(d.options.delivered).not.toHaveBeenCalled();
    expect(d.session().queuedMessages?.[0]).toMatchObject({ id: "first", error: "Refused" });
  });

  it("defers the selected message if the turn finishes during preparation", async () => {
    const d = delivery();
    d.patch({ sendingQueuedMessageId: d.options.message.id });
    const prepared = deferred<string>();
    d.options.prepare.mockReturnValueOnce(prepared.promise);
    let check!: () => void;
    const sending = deliverQueuedFollowUp({
      ...d.options, selected: true, observe: listener => { check = listener; return vi.fn(); },
    });
    d.patch({ busy: false });
    check();
    expect(await sending).toBe(false);
    prepared.resolve("late");
    await Promise.resolve();
    expect(d.options.steer).not.toHaveBeenCalled();
    expect(d.options.deferred).toHaveBeenCalledOnce();
  });

  it("keeps a late rejection after Stop", async () => {
    const d = delivery();
    d.patch({ sendingQueuedMessageId: d.options.message.id });
    const answer = deferred<void>();
    d.options.steer.mockReturnValueOnce(answer.promise);
    const sending = deliverQueuedFollowUp({ ...d.options, selected: true });
    await vi.waitFor(() => expect(d.options.steer).toHaveBeenCalledOnce());
    d.stop();
    answer.reject(new Error("No acknowledgement"));
    expect(await sending).toBe(false);
    expect(d.session().queuedMessages?.[0].error).toBe("No acknowledgement");
  });

  it("bounds a window steer after the turn and ignores its late acknowledgement", async () => {
    vi.useFakeTimers();
    try {
      const d = delivery();
      d.patch({ sendingQueuedMessageId: d.options.message.id });
      const answer = deferred<void>();
      d.options.steer.mockReturnValueOnce(answer.promise);
      let check!: () => void;
      const remove = vi.fn();
      const sending = deliverQueuedFollowUp({
        ...d.options, selected: true, observe: listener => { check = listener; return remove; },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(d.options.steer).toHaveBeenCalledOnce();
      expect(d.options.failed).not.toHaveBeenCalled();
      d.patch({ busy: false });
      check();
      await vi.advanceTimersByTimeAsync(2_001);
      expect(await sending).toBe(false);
      expect(remove).toHaveBeenCalledOnce();
      expect(d.session().queuedMessages?.[0].error).toContain("not confirmed");
      answer.resolve();
      await Promise.resolve();
      expect(d.options.delivered).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for cold startup and never lets a later message overtake the head", async () => {
    const d = delivery();
    d.patch({ turnReady: false });
    expect(await deliverQueuedFollowUp(d.options)).toBe(false);
    expect(d.options.prepare).not.toHaveBeenCalled();
    d.patch({ turnReady: true });
    expect(
      await deliverQueuedFollowUp({
        ...d.options,
        message: d.session().queuedMessages![1],
      }),
    ).toBe(false);
    expect(d.options.steer).not.toHaveBeenCalled();
    expect(await deliverQueuedFollowUp(d.options)).toBe(true);
    expect(d.options.steer).toHaveBeenCalledWith("Use TypeScript", expect.any(Function));
    expect(d.session().queuedMessages?.map((message) => message.id)).toEqual([
      "second",
    ]);
  });

  it("keeps the message pending until the provider acknowledges delivery", async () => {
    const d = delivery();
    const accepted = deferred<void>();
    d.options.steer.mockImplementation(() => accepted.promise);
    const sending = deliverQueuedFollowUp(d.options);
    await Promise.resolve();
    expect(d.session().queuedMessages?.[0]).toBe(d.options.message);
    expect(d.options.delivered).not.toHaveBeenCalled();
    accepted.resolve();
    expect(await sending).toBe(true);
    expect(d.session().busy).toBe(true);
  });

  it.each(["edit", "delete", "stop", "question", "switch"])(
    "honors a %s while attachments or prompt context are being prepared",
    async (action) => {
      const d = delivery();
      const prepared = deferred<string>();
      d.options.prepare.mockImplementation(() => prepared.promise);
      const sending = deliverQueuedFollowUp(d.options);
      if (action === "edit")
        d.patch({ queuedMessages: [{ ...d.options.message, text: "Edited" }] });
      if (action === "delete") d.patch({ queuedMessages: [] });
      if (action === "stop") d.stop();
      if (action === "question")
        d.patch({ pendingQuestion: { requestId: 1, questions: [] } });
      if (action === "switch")
        d.patch({
          pendingSwitch: {
            from: "codex",
            fromModel: "model",
            fromSettings: {},
          },
        });
      prepared.resolve("prepared");
      expect(await sending).toBe(false);
      expect(d.options.steer).not.toHaveBeenCalled();
      expect(d.options.delivered).not.toHaveBeenCalled();
    },
  );

  it.each(["preparation", "provider"])(
    "retains a failed %s without settling the original turn",
    async (failure) => {
      const d = delivery();
      (failure === "preparation"
        ? d.options.prepare
        : d.options.steer
      ).mockRejectedValueOnce(new Error("Connection lost"));
      expect(await deliverQueuedFollowUp(d.options)).toBe(false);
      expect(d.session()).toMatchObject({ busy: true, queueStatus: "paused" });
      expect(d.session().queuedMessages?.[0]).toMatchObject({
        id: "first",
        error: "Connection lost",
      });
      expect(d.options.delivered).not.toHaveBeenCalled();
    },
  );

  it("waits for a new turn when the provider finished during delivery", async () => {
    const d = delivery();
    d.options.steer.mockRejectedValueOnce(new TurnNotReadyError("Turn ended"));
    expect(await deliverQueuedFollowUp(d.options)).toBe(false);
    expect(d.session()).toMatchObject({
      turnReady: false,
      queueStatus: "active",
    });
    expect(d.session().queuedMessages?.[0]).toBe(d.options.message);
    expect(d.options.failed).not.toHaveBeenCalled();
  });
});
