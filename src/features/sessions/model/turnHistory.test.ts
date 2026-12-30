// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  afterRewind,
  afterUndo,
  keepRewindNotes,
  listRewinds,
  rewindNote,
  takeRewindNotes,
  undoRewind,
  undoRewindNote,
} from "./turnHistory";
import { subscribeReviewChanged } from "./checkpoint";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
beforeEach(() => {
  invoke.mockReset();
});

describe("notes on the next send", () => {
  const rewind = { undoId: "r1", messageNumber: 2, files: 1 };

  it("keeps a rewind pending when the bar is dismissed", () => {
    const state = afterRewind({}, rewind);
    expect(state.codeRewind).toEqual(rewind);
    expect(takeRewindNotes({ ...state, codeRewind: undefined }, "next")).toBe(
      `${rewindNote(2)}\n\nnext`,
    );
  });

  it("cancels an undo against the same unsent rewind", () => {
    const state = afterUndo(afterRewind({}, rewind), "r1", 2);
    expect(state.codeRewind).toBeUndefined();
    expect(takeRewindNotes(state, "next")).toBe("next");
  });

  it("reports an undo once the agent has heard about the rewind", () => {
    const state = afterUndo({}, "r1", 2);
    expect(takeRewindNotes(state, "next")).toBe(
      "[Note from Clupiler: the user undid the code rewind to before their message 2. The files that rewind changed are back as they were before it. Re-read any file before editing it.]\n\nnext",
    );
  });

  it("sends paragraphs oldest first and preserves another rewind to the same turn", () => {
    const first = afterRewind(afterUndo({}, "r0", 4), rewind);
    const latest = { ...rewind, undoId: "r2" };
    const state = afterUndo(afterRewind(first, latest), "r1", 2);
    expect(state.codeRewind).toEqual(latest);
    expect(takeRewindNotes(state, "next")).toBe(
      `${undoRewindNote(4)}\n\n${rewindNote(2)}\n\nnext`,
    );
    expect(first.pendingRewindNotes).toHaveLength(2);
  });

  it("keeps the notes of a send that failed, once each", () => {
    const sent = afterRewind({}, rewind).pendingRewindNotes!;
    const kept = keepRewindNotes({}, sent);
    expect(kept).toEqual([{ ...sent[0], maybeHeard: true }]);
    expect(takeRewindNotes({ pendingRewindNotes: kept }, "next")).toBe(
      `${rewindNote(2)}\n\nnext`,
    );
    expect(keepRewindNotes({ pendingRewindNotes: kept }, sent)).toEqual(kept);
    expect(keepRewindNotes({}, [])).toBeUndefined();
  });

  it("reports an undo when a failed send may have delivered the rewind note", () => {
    const sent = afterRewind({}, rewind).pendingRewindNotes!;
    const failed = { pendingRewindNotes: keepRewindNotes({}, sent) };
    expect(takeRewindNotes(afterUndo(failed, "r1", 2), "next")).toBe(
      `${undoRewindNote(2)}\n\nnext`,
    );
  });

  it("honours a saved bar from before the queue existed", () => {
    const legacy = { codeRewind: rewind };
    expect(takeRewindNotes(legacy, "next")).toBe(`${rewindNote(2)}\n\nnext`);
    expect(takeRewindNotes(afterUndo(legacy, "r1", 2), "next")).toBe("next");
    const sent = { codeRewind: { ...rewind, noteSent: true } };
    expect(takeRewindNotes(afterUndo(sent, "r1", 2), "next")).toBe(
      `${undoRewindNote(2)}\n\nnext`,
    );
  });
});

it("lists rewinds for this chat in its work folder", async () => {
  const entries = [{ undoId: "r", turnId: "t", createdAt: 1, files: 2 }];
  invoke.mockResolvedValueOnce(entries);
  await expect(listRewinds("s", "/work")).resolves.toEqual(entries);
  expect(invoke).toHaveBeenCalledWith("session_checkpoint_rewinds", {
    sessionId: "s",
    cwd: "/work",
  });
});

it("refreshes the chat even when undo is refused", async () => {
  const changed = vi.fn();
  const unsubscribe = subscribeReviewChanged(changed);
  try {
    invoke.mockRejectedValueOnce("changed");
    await expect(undoRewind("s", "/work", "r")).rejects.toBe("changed");
    expect(changed).toHaveBeenCalledExactlyOnceWith("s");
  } finally {
    unsubscribe();
  }
});
