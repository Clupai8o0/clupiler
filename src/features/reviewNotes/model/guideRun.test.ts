import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dropGuide,
  guideSnapshot,
  guideState,
  resetGuides,
  startGuide,
  subscribeGuide,
  type GuideAsk,
} from "./guideRun";
import type { GuideFile } from "./readingGuide";

const files: GuideFile[] = Array.from({ length: 8 }, (_, index) => ({
  path: `src/f${index}.ts`,
  additions: index + 1,
  deletions: 0,
}));
const paths = files.map((file) => file.path);
const reply = JSON.stringify(
  [...paths].reverse().map((path) => ({ path, why: `read ${path}` })),
);

/** An agent that answers when told to. */
function agent() {
  const asked: { prompt: string; signal: AbortSignal }[] = [];
  let settle: { resolve: (text: string) => void; reject: (error: unknown) => void } | undefined;
  const ask: GuideAsk = (prompt, signal) => {
    asked.push({ prompt, signal });
    return new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
  };
  return {
    ask,
    asked,
    answer: async (text: string) => {
      settle!.resolve(text);
      await Promise.resolve();
      await Promise.resolve();
    },
    fail: async (error: unknown) => {
      settle!.reject(error);
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

beforeEach(() => {
  resetGuides();
});

describe("asking for a reading guide", () => {
  it("starts with nothing, and says it is writing the moment it is asked", () => {
    const a = agent();
    expect(guideState("chat", paths)).toEqual({ status: "idle" });
    startGuide("chat", files, a.ask);
    expect(guideState("chat", paths)).toEqual({ status: "writing" });
    expect(a.asked).toHaveLength(1);
    expect(a.asked[0].prompt).toContain("src/f0.ts (+1 -0)");
  });

  it("holds the guide once the agent answers, in the agent's order", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    await a.answer(`Here you go:\n${reply}`);
    const state = guideState("chat", paths);
    expect(state.status).toBe("ready");
    if (state.status !== "ready") {
      return;
    }
    expect(state.order).toEqual([...paths].reverse());
    expect(state.guide.rows[0]).toEqual({ path: "src/f7.ts", why: "read src/f7.ts" });
    expect(state.added).toBe(0);
  });

  it("asks once while an answer is on its way, and again only when asked again after it", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    startGuide("chat", files, a.ask);
    expect(a.asked).toHaveLength(1);
    await a.answer(reply);
    startGuide("chat", files, a.ask);
    expect(a.asked).toHaveLength(2);
    expect(guideState("chat", paths)).toEqual({ status: "writing" });
  });

  it("says why when the agent fails or answers with no list, and can be asked again", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    await a.fail(new Error("agent is not connected yet"));
    expect(guideState("chat", paths)).toEqual({ status: "failed", error: "agent is not connected yet" });

    startGuide("chat", files, a.ask);
    await a.answer("I would start with the tests.");
    expect(guideState("chat", paths)).toEqual({
      status: "failed",
      error: "The agent did not send a reading order. Try again.",
    });
  });

  it("keeps each chat's guide apart", async () => {
    const a = agent();
    startGuide("one", files, a.ask);
    await a.answer(reply);
    expect(guideState("one", paths).status).toBe("ready");
    expect(guideState("two", paths)).toEqual({ status: "idle" });
  });
});

describe("a guide and a diff that moves on", () => {
  it("puts files added since last, counts them, and leaves out files that are gone", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    await a.answer(reply);
    const now = ["src/new.ts", ...paths.filter((path) => path !== "src/f7.ts")];
    const state = guideState("chat", now);
    expect(state.status).toBe("ready");
    if (state.status !== "ready") {
      return;
    }
    expect(state.order[0]).toBe("src/f6.ts");
    expect(state.order.at(-1)).toBe("src/new.ts");
    expect(state.order).not.toContain("src/f7.ts");
    expect(state.added).toBe(1);
  });

  it("hands back the same kept guide while nothing changed, so a list does not redraw", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    await a.answer(reply);
    expect(guideSnapshot("chat")).toBe(guideSnapshot("chat"));
    expect(guideState("chat", [...paths])).toEqual(guideState("chat", paths));
  });
});

describe("dropping a guide", () => {
  it("forgets a finished guide", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    await a.answer(reply);
    dropGuide("chat");
    expect(guideState("chat", paths)).toEqual({ status: "idle" });
  });

  it("stops the agent's answer from landing, and tells the agent to stop", async () => {
    const a = agent();
    startGuide("chat", files, a.ask);
    dropGuide("chat");
    expect(a.asked[0].signal.aborted).toBe(true);
    await a.answer(reply);
    expect(guideState("chat", paths)).toEqual({ status: "idle" });
  });

  it("ignores a late answer to a question that was asked again", async () => {
    const first = agent();
    const second = agent();
    startGuide("chat", files, first.ask);
    dropGuide("chat");
    startGuide("chat", files, second.ask);
    await first.answer(reply);
    expect(guideState("chat", paths)).toEqual({ status: "writing" });
    await second.fail(new Error("no"));
    expect(guideState("chat", paths)).toEqual({ status: "failed", error: "no" });
  });
});

describe("listening for a guide", () => {
  it("is told when it starts, lands, fails or is dropped, for that chat only", async () => {
    const a = agent();
    const heard = vi.fn();
    const other = vi.fn();
    const stop = subscribeGuide("chat", heard);
    subscribeGuide("elsewhere", other);
    startGuide("chat", files, a.ask);
    expect(heard).toHaveBeenCalledTimes(1);
    await a.answer(reply);
    expect(heard).toHaveBeenCalledTimes(2);
    dropGuide("chat");
    expect(heard).toHaveBeenCalledTimes(3);
    dropGuide("chat");
    expect(heard).toHaveBeenCalledTimes(3);
    stop();
    startGuide("chat", files, a.ask);
    expect(heard).toHaveBeenCalledTimes(3);
    expect(other).not.toHaveBeenCalled();
  });
});
