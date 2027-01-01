import { describe, expect, it } from "vitest";
import type { Block } from "./session";
import { earlierPrompts, recallStep } from "./promptRecall";
import { consumeStashCommand, STASH_COMMAND } from "./stashCommand";

const block = (id: string, role: Block["role"], text: string, patch: Partial<Block> = {}): Block => ({
  id,
  role,
  text,
  ...patch,
});

describe("earlierPrompts", () => {
  it("lists what the person sent, newest first", () => {
    const blocks = [
      block("1", "user", "first"),
      block("2", "assistant", "reply"),
      block("3", "user", "second"),
    ];
    expect(earlierPrompts(blocks)).toEqual(["second", "first"]);
  });

  it("skips drafts, the app's own messages and empty ones", () => {
    const blocks = [
      block("1", "user", "kept"),
      block("2", "user", "continue", { internal: true }),
      block("3", "user", "saved for later", { draft: true }),
      block("4", "user", "   "),
    ];
    expect(earlierPrompts(blocks)).toEqual(["kept"]);
  });

  it("keeps one of the same prompt sent twice in a row", () => {
    const blocks = [
      block("1", "user", "run the tests"),
      block("2", "user", "run the tests"),
      block("3", "user", "now fix them"),
      block("4", "user", "run the tests"),
    ];
    expect(earlierPrompts(blocks)).toEqual(["run the tests", "now fix them", "run the tests"]);
  });
});

describe("recallStep", () => {
  const prompts = ["third", "second", "first"];

  it("goes to the newest prompt first, then older", () => {
    expect(recallStep(prompts, null, "older")).toBe(0);
    expect(recallStep(prompts, 0, "older")).toBe(1);
  });

  it("stops at the oldest", () => {
    expect(recallStep(prompts, 2, "older")).toBe(2);
  });

  it("comes forward again and ends back at what was typed", () => {
    expect(recallStep(prompts, 2, "newer")).toBe(1);
    expect(recallStep(prompts, 0, "newer")).toBeNull();
    expect(recallStep(prompts, null, "newer")).toBeNull();
  });

  it("does nothing in a chat with no prompts", () => {
    expect(recallStep([], null, "older")).toBeNull();
  });
});

describe("/stash", () => {
  it("is offered as a built-in command", () => {
    expect(STASH_COMMAND).toMatchObject({ kind: "builtin", name: "stash", invocation: "stash" });
  });

  it("is taken off the front of the message", () => {
    expect(consumeStashCommand("/stash half a thought")).toEqual({
      text: "half a thought",
      matched: true,
    });
    expect(consumeStashCommand("  /STASH")).toEqual({ text: "", matched: true });
  });

  it("is left alone anywhere else", () => {
    expect(consumeStashCommand("see /stash")).toEqual({ text: "see /stash", matched: false });
    expect(consumeStashCommand("/stashed")).toEqual({ text: "/stashed", matched: false });
  });
});
