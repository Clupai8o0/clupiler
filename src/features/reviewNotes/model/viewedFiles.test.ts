import { describe, expect, it } from "vitest";
import {
  diffFingerprint, isViewed, markViewed, pruneViewed, sanitizeViewed, unmarkViewed, viewedCount,
  type ViewedFiles,
} from "./viewedFiles";

describe("a file's diff fingerprint", () => {
  it("is the same for the same text and differs when the text does", () => {
    const one = diffFingerprint("@@ -1 +1 @@\n-a\n+b\n");
    expect(diffFingerprint("@@ -1 +1 @@\n-a\n+b\n")).toBe(one);
    expect(diffFingerprint("@@ -1 +1 @@\n-a\n+c\n")).not.toBe(one);
    expect(diffFingerprint("")).not.toBe(one);
    expect(one).toMatch(/^[0-9a-z]+$/);
  });

  it("tells apart texts of the same length", () => {
    expect(diffFingerprint("ab")).not.toBe(diffFingerprint("ba"));
  });
});

describe("viewed ticks", () => {
  const empty: ViewedFiles = {};

  it("ticks a file for the diff it had, without changing the map it was given", () => {
    const ticked = markViewed(empty, "src/a.ts", "f1");
    expect(ticked).toEqual({ "src/a.ts": "f1" });
    expect(empty).toEqual({});
    expect(isViewed(ticked, "src/a.ts", "f1")).toBe(true);
    expect(isViewed(ticked, "src/b.ts", "f1")).toBe(false);
  });

  it("clears the tick when the file's diff changes", () => {
    const ticked = markViewed(empty, "src/a.ts", "f1");
    expect(isViewed(ticked, "src/a.ts", "f2")).toBe(false);
  });

  it("keeps a path's ticks from two diffs side by side, and unticks one of them", () => {
    const both = markViewed(markViewed({}, "a.ts", "commit-a"), "a.ts", "commit-b");
    expect(isViewed(both, "a.ts", "commit-a")).toBe(true);
    expect(isViewed(both, "a.ts", "commit-b")).toBe(true);

    const one = unmarkViewed(both, "a.ts", "commit-b");
    expect(isViewed(one, "a.ts", "commit-a")).toBe(true);
    expect(isViewed(one, "a.ts", "commit-b")).toBe(false);
    expect(unmarkViewed(one, "a.ts", "commit-b")).toBe(one);
    expect(unmarkViewed(one, "a.ts", "commit-a")).toEqual({});
  });

  it("keeps the newest four ticks of a path", () => {
    let viewed = {};
    for (const mark of ["1", "2", "3", "4", "5"]) {
      viewed = markViewed(viewed, "a.ts", mark);
    }
    expect(isViewed(viewed, "a.ts", "1")).toBe(false);
    expect(["2", "3", "4", "5"].every((mark) => isViewed(viewed, "a.ts", mark))).toBe(true);
  });

  it("unticks a file", () => {
    const ticked = markViewed(markViewed(empty, "src/a.ts", "f1"), "src/b.ts", "f2");
    expect(unmarkViewed(ticked, "src/a.ts")).toEqual({ "src/b.ts": "f2" });
    expect(unmarkViewed(ticked, "missing")).toBe(ticked);
  });

  it("counts the ticks that still hold for the files on screen", () => {
    const ticked = { "src/a.ts": "f1", "src/b.ts": "old", "gone.ts": "f9" };
    const files = [
      { path: "src/a.ts", fingerprint: "f1" },
      { path: "src/b.ts", fingerprint: "new" },
      { path: "src/c.ts", fingerprint: "f3" },
    ];
    expect(viewedCount(ticked, files)).toBe(1);
  });

  it("drops ticks for files that left the diff or changed, and keeps the rest", () => {
    const ticked = { "src/a.ts": "f1", "src/b.ts": "old", "gone.ts": "f9" };
    const files = [
      { path: "src/a.ts", fingerprint: "f1" },
      { path: "src/b.ts", fingerprint: "new" },
    ];
    expect(pruneViewed(ticked, files)).toEqual({ "src/a.ts": "f1" });
    const same = { "src/a.ts": "f1" };
    expect(pruneViewed(same, files)).toBe(same);
  });

  it("reads back only a map of text to text", () => {
    expect(sanitizeViewed({ "src/a.ts": "f1", "b.ts": 3, "": "f2", "c.ts": "" })).toEqual({ "src/a.ts": "f1" });
    expect(sanitizeViewed(["a"])).toEqual({});
    expect(sanitizeViewed(null)).toEqual({});
  });
});
