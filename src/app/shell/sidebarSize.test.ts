import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");

// Sidebar.tsx only loses code: lower this as pieces move out, never raise it.
const MAX_LINES = 3_584;

describe("Sidebar.tsx size", () => {
  it("does not grow", () => {
    // Count newlines like wc -l, excluding the empty entry after the last one.
    expect(source.split("\n").length - 1).toBeLessThanOrEqual(MAX_LINES);
  });
});
