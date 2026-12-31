import { describe, expect, it } from "vitest";
import { appendPreparingHandoff } from "./handoff";
import {
  canDispatchQueuedHead,
  canSteerQueuedHead,
  dequeueQueuedMessage,
  editQueuedMessage,
  isEditingQueuedHead,
  queuedHead,
  queuedMessageForSubmit,
  selectQueuedSteer,
  sendQueuedNext,
  stopsForQueuedRow,
} from "./messageQueue";
import { newSession, type QueuedMessage, type Session } from "./session";

function queued(id: string, text = id): QueuedMessage {
  return { id, text, attachments: [] };
}

function chat(patch: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/tmp/project"),
    queuedMessages: [queued("a", "first"), queued("b", "second")],
    queueStatus: "active",
    ...patch,
  };
}

describe("queuedHead", () => {
  it("releases only an error pause and leaves another message's editor open", () => {
    const failed = { ...queued("a"), error: "Refused" };
    const blocked = chat({ queuedMessages: [failed], queueStatus: "paused" });
    const fixed = editQueuedMessage(blocked, "a", "fixed");
    expect(canDispatchQueuedHead(fixed)).toBe(true);
    expect(fixed.queuedMessages).toEqual([queued("a", "fixed")]);
    const hold = { owner: "user" as const, key: "user", ids: ["a"], seq: 1 };
    expect(editQueuedMessage({ ...blocked, queueHolds: [hold] }, "a", "fixed").queueStatus).toBe("paused");
    const stopped = chat({ queueStatus: "paused", queuedMessages: [queued("b"), failed] });
    const remaining = dequeueQueuedMessage(stopped, "b");
    expect(editQueuedMessage(remaining, "a", "fixed").queueStatus).toBe("paused");
    expect(dequeueQueuedMessage(remaining, "a").queueStopped).toBeUndefined();
    const paused = chat({ queueStatus: "paused", editingQueuedMessageId: "b" });
    expect(editQueuedMessage(paused, "a", "fixed")).toMatchObject({ queueStatus: "paused", editingQueuedMessageId: "b" });
  });

  it("runs the explicit selection next from a paused queue and skips failed rows", () => {
    const failed = { ...queued("a"), error: "Try again" };
    const selected = { ...queued("c"), error: "Try again" };
    const running = chat({ busy: true, queueStatus: "paused", queuedMessages: [failed, queued("b"), selected] });
    const next = { ...sendQueuedNext(running, selected), busy: false };
    expect(queuedMessageForSubmit(next, "c", "dispatch")?.error).toBeUndefined();
    expect(queuedHead(next)?.id).toBe("c");
    const after = dequeueQueuedMessage(next, "c");
    expect(queuedMessageForSubmit(after, "b", "dispatch")?.id).toBe("b");
    const last = dequeueQueuedMessage(after, "b");
    expect(last.queueStatus).toBe("paused");
    expect(queuedHead(last)).toBeUndefined();
    expect(queuedMessageForSubmit(last, "a", "steer")).toEqual(failed);
  });

  it("respects only pauses that occur after a window steer is selected", () => {
    const running = chat({ busy: true, queueStatus: "paused" });
    const selected = running.queuedMessages![1];
    const preparing = selectQueuedSteer(running, selected);
    const ended = { ...preparing, busy: false };
    const next = sendQueuedNext(ended, selected);
    expect(next.queueStatus).toBe("active");
    expect(queuedHead(next)?.id).toBe(selected.id);
    expect(sendQueuedNext({ ...ended, queueStatus: "paused" }, selected).queueStatus).toBe("paused");
  });

  it("keeps the message that finishes a stopped task ahead of a missed steer", () => {
    const steer = queued("b", "second");
    const next = sendQueuedNext(
      chat({ queuedMessages: [queued("continue:u1"), queued("a"), steer] }),
      steer,
    );
    expect(next.queuedMessages?.map((row) => row.id)).toEqual(["continue:u1", "b", "a"]);
  });

  it("returns the first queued follow-up", () => {
    expect(queuedHead(chat())?.id).toBe("a");
    expect(queuedHead(chat({ queuedMessages: undefined }))).toBeUndefined();
  });
});

describe("isEditingQueuedHead", () => {
  it("is true only when the head row is the one being edited", () => {
    expect(isEditingQueuedHead(chat())).toBe(false);
    expect(isEditingQueuedHead(chat({ editingQueuedMessageId: "a" }))).toBe(
      true,
    );
    expect(isEditingQueuedHead(chat({ editingQueuedMessageId: "b" }))).toBe(
      false,
    );
  });
});

describe("stopsForQueuedRow", () => {
  const picked = (patch: Partial<Session> = {}) => {
    const session = chat({ busy: true, turnReady: true });
    return { ...sendQueuedNext(session, session.queuedMessages![1]), ...patch };
  };

  it("stops the turn for the row picked with Send now", () => {
    expect(stopsForQueuedRow(picked(), "b")).toBe(true);
  });

  it("leaves the turn alone once that row would not run next", () => {
    expect(stopsForQueuedRow(picked({ queuedMessages: [queued("a"), queued("b")] }), "b")).toBe(false);
    expect(stopsForQueuedRow(dequeueQueuedMessage(picked(), "b"), "b")).toBe(false);
    expect(stopsForQueuedRow(picked({ editingQueuedMessageId: "b" }), "b")).toBe(false);
    expect(stopsForQueuedRow(picked({ queueStatus: "paused" }), "b")).toBe(false);
  });
});

describe("canDispatchQueuedHead", () => {
  it("dispatches an idle session with a queued head", () => {
    expect(canDispatchQueuedHead(chat())).toBe(true);
  });

  it("holds while the session is busy, paused, or resuming", () => {
    expect(canDispatchQueuedHead(chat({ busy: true }))).toBe(false);
    expect(canDispatchQueuedHead(chat({ queueStatus: "paused" }))).toBe(false);
    expect(canDispatchQueuedHead(chat({ queueStatus: "resuming" }))).toBe(
      false,
    );
  });

  it("holds while the last turn is stopped at a usage limit", () => {
    expect(
      canDispatchQueuedHead(chat({ usageLimit: { resetsAt: 1_000 } })),
    ).toBe(false);
  });

  it("holds only when the head item is being edited", () => {
    expect(canDispatchQueuedHead(chat({ editingQueuedMessageId: "a" }))).toBe(
      false,
    );
    expect(canDispatchQueuedHead(chat({ editingQueuedMessageId: "b" }))).toBe(
      true,
    );
  });

  it("does not dispatch during a preparing handoff", () => {
    const preparing = appendPreparingHandoff(
      chat({ queuedMessages: [queued("a")] }),
      "claude",
      "cursor",
    );
    expect(canDispatchQueuedHead(preparing)).toBe(false);
  });

  it("does not dispatch an empty queue", () => {
    expect(canDispatchQueuedHead(chat({ queuedMessages: undefined }))).toBe(
      false,
    );
  });
});

describe("canSteerQueuedHead", () => {
  it("still takes follow-ups while an optional asynchronous question is open", () => {
    expect(
      canSteerQueuedHead(
        chat({
          busy: true,
          turnReady: true,
          pendingQuestion: { requestId: 1, questions: [], autoResolveAt: 1000 },
        }),
      ),
    ).toBe(true);
  });
  it("holds during startup and allows delivery once the busy turn is ready", () => {
    expect(canSteerQueuedHead(chat({ busy: true }))).toBe(false);
    expect(canSteerQueuedHead(chat({ busy: true, turnReady: true }))).toBe(
      true,
    );
    expect(canSteerQueuedHead(chat({ turnReady: true }))).toBe(false);
  });

  it.each([
    { queueStatus: "paused" as const },
    { queueStatus: "resuming" as const },
    { editingQueuedMessageId: "a" },
    { worktreePreparing: true },
    { worktreeRemoved: true },
    { usageLimit: { resetsAt: 1000 } },
    { pendingQuestion: { requestId: 1, questions: [] } },
  ])("holds an unavailable session: %j", (patch) => {
    expect(
      canSteerQueuedHead(chat({ busy: true, turnReady: true, ...patch })),
    ).toBe(false);
  });

  it.each(["plan", "orchestrate"] as const)(
    "waits for an idle turn for %s",
    (intent) => {
      expect(
        canSteerQueuedHead(
          chat({
            busy: true,
            turnReady: true,
            queuedMessages: [{ ...queued("a"), intent }],
          }),
        ),
      ).toBe(false);
    },
  );
});

describe("dequeueQueuedMessage", () => {
  it("drops the id and clears queue state when the last item goes", () => {
    const one = chat({ queuedMessages: [queued("a")], queueStatus: "active" });
    expect(dequeueQueuedMessage(one, "a")).toMatchObject({
      queuedMessages: undefined,
      queueStatus: undefined,
    });
  });

  it("keeps editing another row after the head is sent", () => {
    const next = dequeueQueuedMessage(
      chat({ editingQueuedMessageId: "b" }),
      "a",
    );
    expect(next.queuedMessages?.map((message) => message.id)).toEqual(["b"]);
    expect(next.editingQueuedMessageId).toBe("b");
    expect(next.queueStatus).toBe("active");
  });
});

describe("queuedMessageForSubmit", () => {
  it("only auto-dispatches the idle head", () => {
    expect(queuedMessageForSubmit(chat(), "a", "dispatch")?.id).toBe("a");
    expect(queuedMessageForSubmit(chat(), "b", "dispatch")).toBeUndefined();
    expect(
      queuedMessageForSubmit(chat({ busy: true }), "a", "dispatch"),
    ).toBeUndefined();
  });

  it("lets Steer target any remaining row, including while busy or paused", () => {
    expect(queuedMessageForSubmit(chat({ busy: true }), "b", "steer")?.id).toBe(
      "b",
    );
    expect(
      queuedMessageForSubmit(chat({ queueStatus: "paused" }), "a", "steer")?.id,
    ).toBe("a");
    expect(queuedMessageForSubmit(chat(), "missing", "steer")).toBeUndefined();
  });
});
