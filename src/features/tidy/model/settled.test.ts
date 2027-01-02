import { afterEach, describe, expect, it } from "vitest";
import { publishQueuedChats, publishSnoozed, queuedNow, settledChats, snoozedNow } from "./settled";

const SAFE = "Safe to close: nothing left to do.";
const HANDOVER = "Safe to close, handover ready: .claude/handoff.md";
const UNSAFE = "Not safe to close: tests are still running.";

function chat(extra: Record<string, unknown> = {}) {
  return { id: "a", lastReply: SAFE, ...extra };
}

afterEach(() => {
  publishQueuedChats([]);
  publishSnoozed([]);
});

describe("settledChats", () => {
  it("keeps an idle chat whose last reply is safe to close", () => {
    expect(settledChats([chat()]).map((row) => row.id)).toEqual(["a"]);
  });

  it("reads the close line through the shared parser, including a transcript", () => {
    const fromReply = settledChats([chat({ lastReply: "Done.\n\n" + SAFE })]);
    const fromBlocks = settledChats([{
      id: "b",
      blocks: [{ role: "assistant", text: SAFE }],
    }]);
    const conditional = settledChats([chat({
      id: "c",
      lastReply: "Safe to close: if the tests pass.",
    })]);
    expect(fromReply.map((row) => row.id)).toEqual(["a"]);
    expect(fromBlocks.map((row) => row.id)).toEqual(["b"]);
    expect(conditional).toEqual([]);
  });

  it("leaves out a chat that is still working", () => {
    expect(settledChats([chat({ working: true })])).toEqual([]);
  });

  it("leaves out a chat with something queued", () => {
    expect(settledChats([chat({ queued: true })])).toEqual([]);
  });

  it("leaves out a chat that needs you", () => {
    expect(settledChats([chat({ needsYou: true })])).toEqual([]);
  });

  it("leaves out a pinned chat", () => {
    expect(settledChats([chat({ pinned: true })])).toEqual([]);
  });

  it("leaves out a snoozed chat", () => {
    expect(settledChats([chat({ snoozed: true })])).toEqual([]);
    expect(settledChats([chat({ snoozedUntil: 2_000 })], 1_000)).toEqual([]);
    expect(settledChats([chat({ snoozedUntil: 1_000 })], 1_000).map((row) => row.id)).toEqual(["a"]);
  });

  it("leaves out an archived chat", () => {
    expect(settledChats([chat({ archived: true })])).toEqual([]);
  });

  it("leaves out a handover line and a not-safe line", () => {
    expect(settledChats([chat({ lastReply: HANDOVER })])).toEqual([]);
    expect(settledChats([chat({ lastReply: UNSAFE })])).toEqual([]);
    expect(settledChats([chat({ lastReply: "See you tomorrow." })])).toEqual([]);
  });

  it("ignores an older safe line once the person has written again", () => {
    expect(settledChats([{
      id: "a",
      blocks: [
        { role: "assistant", text: SAFE },
        { role: "user", text: "one more thing" },
      ],
    }])).toEqual([]);
  });

  it("uses a provided close state only when there is no reply to read", () => {
    expect(settledChats([chat({
      lastReply: undefined,
      close: { kind: "safe", detail: "" },
    })]).map((row) => row.id)).toEqual(["a"]);
    expect(settledChats([chat({
      lastReply: HANDOVER,
      close: { kind: "safe", detail: "" },
    })])).toEqual([]);
    expect(settledChats([chat({
      lastReply: undefined,
      close: { kind: "handover", detail: "notes" },
    })])).toEqual([]);
  });

  it("keeps only the settled chats, in the same order", () => {
    const rows = settledChats([
      chat({ id: "safe" }),
      chat({ id: "busy", working: true }),
      chat({ id: "next" }),
    ]);
    expect(rows.map((row) => row.id)).toEqual(["safe", "next"]);
  });
});

describe("queued and snoozed flags", () => {
  it("publishes which chats have a queue or a snooze", () => {
    expect(queuedNow("a")).toBe(false);
    expect(snoozedNow("a")).toBe(false);
    publishQueuedChats(["a"]);
    publishSnoozed(["b"]);
    expect(queuedNow("a")).toBe(true);
    expect(snoozedNow("b")).toBe(true);
    expect(queuedNow("b")).toBe(false);
  });
});
