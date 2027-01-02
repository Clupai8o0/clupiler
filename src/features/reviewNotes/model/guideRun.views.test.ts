import { beforeEach, describe, expect, it } from "vitest";
import { dropGuide, guideSnapshot, guideState, resetGuides, startGuide } from "./guideRun";

const files = (...paths: string[]) => paths.map((path) => ({ path, additions: 1, deletions: 0 }));
const answer = (...paths: string[]) => JSON.stringify(paths.map((path) => ({ path, why: "read it" })));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetGuides();
});

describe("one chat's guide in more than one diff", () => {
  it("keeps one guide for the chat and works out each list of files from it", async () => {
    const one = ["a.ts", "b.ts"];
    const two = ["a.ts", "b.ts", "c.ts"];
    startGuide("chat", files(...one), async () => answer(...one));
    await settle();

    const first = guideState("chat", one);
    const second = guideState("chat", two);
    expect(first.status).toBe("ready");
    expect(second).toMatchObject({ status: "ready", added: 1 });
    // Two mounted diffs read in turn: what they subscribe to is one object.
    const kept = guideSnapshot("chat");
    expect(guideState("chat", one)).toEqual(first);
    expect(guideState("chat", two)).toEqual(second);
    expect(guideSnapshot("chat")).toBe(kept);
  });

  it("says it failed when the answer is not text, instead of writing forever", async () => {
    startGuide("chat", files("a.ts"), async () => ({ not: "text" }) as unknown as string);
    await settle();
    expect(guideState("chat", ["a.ts"]).status).toBe("failed");
  });

  it("keeps at most sixteen chats' guides, and stops the oldest one's run", async () => {
    let stopped = false;
    startGuide("chat-0", files("a.ts"), (_prompt, signal) => {
      signal.addEventListener("abort", () => {
        stopped = true;
      });
      return new Promise(() => {});
    });
    for (let index = 1; index <= 16; index += 1) {
      startGuide(`chat-${index}`, files("a.ts"), async () => answer("a.ts"));
    }
    await settle();
    expect(stopped).toBe(true);
    expect(guideState("chat-0", ["a.ts"]).status).toBe("idle");
    expect(guideState("chat-16", ["a.ts"]).status).toBe("ready");
    dropGuide("chat-16");
    expect(guideState("chat-16", ["a.ts"]).status).toBe("idle");
  });
});
