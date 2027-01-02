import { describe, expect, it } from "vitest";
import { buildUnifiedFile } from "../../source-control/model/unifiedDiff";
import {
  capViewed,
  diffRelativePath,
  fileFingerprint,
  hideFiles,
  tickKeys,
} from "./viewTicks";

function file(id: string, before = "alpha\n", after = "beta\n") {
  return { id, path: `/repo/${id}`, label: id, additions: 1, deletions: 1, blocks: buildUnifiedFile(before, after).blocks };
}

describe("a file's fingerprint", () => {
  it("is the same for the same diff and differs when the diff does", () => {
    expect(fileFingerprint(file("a"))).toBe(fileFingerprint(file("a")));
    expect(fileFingerprint(file("a"))).not.toBe(fileFingerprint(file("a", "alpha\n", "gamma\n")));
  });

  it("is worked out once for a file model", () => {
    const model = file("a");
    const first = fileFingerprint(model);
    model.blocks = [];
    expect(fileFingerprint(model)).toBe(first);
  });

  it("is not known while the diff loads", () => {
    expect(fileFingerprint({ ...file("a"), blocks: [], emptyMessage: "Loading…" })).toBeUndefined();
  });
});

describe("paths and keys", () => {
  it("reads a repo path off the label, with or without a staging suffix", () => {
    expect(diffRelativePath({ path: "/home/build/app/src/a.ts", label: "src/a.ts (Staged)" })).toBe("src/a.ts");
    expect(diffRelativePath({ path: "src/b.ts", label: "src/a.ts → src/b.ts" })).toBe("src/b.ts");
  });

  it("keeps a staged and an unstaged entry of one file apart", () => {
    const keys = tickKeys([
      { id: "staged:a", path: "/repo/a" },
      { id: "unstaged:a", path: "/repo/a" },
      { id: "b", path: "/repo/b" },
    ]);
    expect(keys.get("staged:a")).not.toBe(keys.get("unstaged:a"));
    expect(keys.get("b")).toBe("/repo/b");
  });

  it("keeps the list itself when nothing is hidden, and never hides the focused file", () => {
    const files = [file("a.ts"), file("a.test.ts"), file("package-lock.json")];
    expect(hideFiles(files, { tests: false, generated: false }).shown).toBe(files);
    const { shown, hidden } = hideFiles(files, { tests: true, generated: true }, "a.test.ts");
    expect(shown.map((entry) => entry.id)).toEqual(["a.ts", "a.test.ts"]);
    expect(hidden.map((entry) => entry.id)).toEqual(["package-lock.json"]);
  });

  it("never hides the only file of a view", () => {
    const only = [file("a.test.ts")];
    const all = { tests: true, generated: true };
    expect(hideFiles(only, all)).toEqual({ shown: only, hidden: [] });
  });
});

describe("how many ticks a chat keeps", () => {
  it("drops paths not in view first, then the oldest", () => {
    const viewed = { old: "1", here: "2", gone: "3", new: "4" };
    expect(capViewed(viewed, new Set(["here", "new"]), 3)).toEqual({ here: "2", gone: "3", new: "4" });
    expect(capViewed(viewed, new Set(["here", "new"]), 1)).toEqual({ new: "4" });
    expect(capViewed(viewed, new Set(), 4)).toBe(viewed);
  });
});
