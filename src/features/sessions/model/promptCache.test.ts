import { describe, expect, it } from "vitest";
import type { Block } from "./session";
import { cacheLeft, cacheWindow } from "./promptCache";

const MIN = 60_000;

const turn = (patch: Partial<Block> = {}): Block => ({
  id: "u1",
  role: "user",
  text: "hi",
  startedAt: 1_000,
  durationMs: 2_000,
  turnMetrics: { cacheWriteTokens: 500 },
  ...patch,
});

describe("cacheWindow", () => {
  it("is five minutes for Claude, exactly", () => {
    expect(cacheWindow("claude", { cacheWriteTokens: 10 })).toEqual({ ms: 5 * MIN, exact: true });
    expect(cacheWindow("claude", { cacheReadTokens: 10 })).toEqual({ ms: 5 * MIN, exact: true });
  });

  it("is an hour for Claude when the turn wrote the long cache", () => {
    expect(cacheWindow("claude", { cacheWriteTokens: 10, cacheWrite1hTokens: 10 })).toEqual({
      ms: 60 * MIN,
      exact: true,
    });
  });

  it("is about five minutes for Codex", () => {
    expect(cacheWindow("codex", { cacheReadTokens: 10 })).toEqual({ ms: 5 * MIN, exact: false });
  });

  it("is unknown for a provider that publishes no window", () => {
    expect(cacheWindow("cursor", { cacheReadTokens: 10 })).toBeNull();
    expect(cacheWindow("grok", { cacheReadTokens: 10 })).toBeNull();
  });

  it("is unknown when the turn used no cache", () => {
    expect(cacheWindow("claude", { inputTokens: 10 })).toBeNull();
    expect(cacheWindow("claude", undefined)).toBeNull();
  });
});

describe("cacheLeft", () => {
  const chat = (blocks: Block[], busy = false) => ({ harness: "claude" as const, blocks, busy });

  it("counts down from the end of the last turn", () => {
    expect(cacheLeft(chat([turn()]), 3_000 + MIN)).toEqual({ leftMs: 4 * MIN, exact: true });
  });

  it("reaches zero when the window ends and stays there", () => {
    expect(cacheLeft(chat([turn()]), 3_000 + 5 * MIN)).toEqual({ leftMs: 0, exact: true });
    expect(cacheLeft(chat([turn()]), 3_000 + 9 * MIN)).toEqual({ leftMs: 0, exact: true });
  });

  it("uses the latest finished turn and skips a saved draft", () => {
    const blocks = [
      turn({ id: "u1", startedAt: 1_000 }),
      turn({ id: "u2", startedAt: 10 * MIN, durationMs: MIN }),
      turn({ id: "u3", startedAt: 20 * MIN, draft: true, durationMs: undefined }),
    ];
    expect(cacheLeft(chat(blocks), 12 * MIN)).toEqual({ leftMs: 4 * MIN, exact: true });
  });

  it("shows nothing while a turn runs", () => {
    expect(cacheLeft(chat([turn()], true), 3_000 + MIN)).toBeNull();
  });

  it("shows nothing before any turn has finished, or with no window", () => {
    expect(cacheLeft(chat([]), 5_000)).toBeNull();
    expect(cacheLeft(chat([turn({ durationMs: undefined })]), 5_000)).toBeNull();
    expect(cacheLeft({ harness: "cursor", blocks: [turn()], busy: false }, 5_000)).toBeNull();
  });
});
