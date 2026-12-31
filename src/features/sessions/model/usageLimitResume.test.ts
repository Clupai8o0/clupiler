import { describe, expect, it } from "vitest";
import { newSession, type Session } from "./session";
import { USAGE_LIMIT_RESUME_GRACE_MS } from "./usageLimit";
import {
  armedChatGone,
  dueArmedResumes,
  nextArmedResumes,
  nextArmedCheck,
  readArmedResumes,
} from "./usageLimitResume";

const T = 1_900_000_000_000;

function chat(id: string, usageLimit?: Session["usageLimit"]): Session {
  return { ...newSession("codex", "/tmp/project"), id, usageLimit };
}

describe("the saved list of chats set to resume at their limit reset", () => {
  it("lists a loaded chat that is armed and has a reset time", () => {
    const next = nextArmedResumes({}, [
      chat("a", { resetsAt: T, resumeAtReset: true }),
      chat("b", { resetsAt: T }),
      chat("c", { resumeAtReset: true }),
      chat("d"),
    ]);
    expect(next).toEqual({ a: T });
  });

  it("keeps a chat that is not loaded, such as after a restart", () => {
    const saved = { gone: T };
    expect(nextArmedResumes(saved, [chat("a")])).toBe(saved);
  });

  it("drops a loaded chat once it is no longer armed", () => {
    const saved = { a: T, b: T + 1 };
    expect(nextArmedResumes(saved, [chat("a", { resetsAt: T })])).toEqual({
      b: T + 1,
    });
    expect(nextArmedResumes(saved, [chat("b")])).toEqual({ a: T });
  });

  it("follows a reset time that changed", () => {
    expect(
      nextArmedResumes({ a: T }, [chat("a", { resetsAt: T + 5, resumeAtReset: true })]),
    ).toEqual({ a: T + 5 });
  });

  it("returns the same list when nothing changed", () => {
    const saved = { a: T, gone: T };
    expect(
      nextArmedResumes(saved, [chat("a", { resetsAt: T, resumeAtReset: true })]),
    ).toBe(saved);
  });
});

describe("which chats to load because their reset has passed", () => {
  const due = T + USAGE_LIMIT_RESUME_GRACE_MS;

  it("names chats that are not loaded and past their reset plus the grace", () => {
    const saved = { late: T + 10, early: T, loaded: T, later: T + 60_000 };
    expect(dueArmedResumes(saved, new Set(["loaded"]), due + 10)).toEqual([
      "early",
      "late",
    ]);
  });

  it("names nothing before the grace has passed", () => {
    expect(dueArmedResumes({ a: T }, new Set(), due - 1)).toEqual([]);
  });

  it("says how long until the next chat that is not loaded comes due", () => {
    const saved = { a: T + 5_000, b: T, loaded: T - 9_000 };
    expect(nextArmedCheck(saved, new Set(["loaded"]), T)).toBe(
      USAGE_LIMIT_RESUME_GRACE_MS,
    );
    expect(nextArmedCheck(saved, new Set(["loaded", "b"]), T)).toBe(
      USAGE_LIMIT_RESUME_GRACE_MS + 5_000,
    );
    expect(nextArmedCheck({}, new Set(), T)).toBeUndefined();
    expect(nextArmedCheck({ loaded: T }, new Set(["loaded"]), T)).toBeUndefined();
  });
});

describe("reading the saved list", () => {
  it("reads what it wrote", () => {
    expect(readArmedResumes(JSON.stringify({ a: T, b: T + 1 }))).toEqual({
      a: T,
      b: T + 1,
    });
  });

  it("starts empty when there is nothing or it cannot be read", () => {
    expect(readArmedResumes(null)).toEqual({});
    expect(readArmedResumes("{not json")).toEqual({});
    expect(readArmedResumes("[1,2]")).toEqual({});
    expect(readArmedResumes('"a"')).toEqual({});
  });

  it("keeps the good entries of a list with bad ones", () => {
    expect(
      readArmedResumes(
        JSON.stringify({ a: T, b: "soon", c: -1, d: null, e: Infinity, f: T + 2 }),
      ),
    ).toEqual({ a: T, f: T + 2 });
  });
});

describe("an armed chat that would not load", () => {
  it("is gone only when its save is confirmed missing", async () => {
    expect(await armedChatGone(async () => null)).toBe(true);
    expect(await armedChatGone(async () => undefined)).toBe(true);
  });

  it("is kept when the save is there", async () => {
    expect(await armedChatGone(async () => chat("a"))).toBe(false);
  });

  it("is kept when the read itself failed, so it can be tried again", async () => {
    expect(
      await armedChatGone(async () => {
        throw new Error("database is locked");
      }),
    ).toBe(false);
  });
});
