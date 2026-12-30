import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseAgentArgs } from "../../scripts/lib/agentSet.mjs";
import { runSet } from "../../scripts/smoke-agents.mjs";
import { parseSmokeScript } from "../../src/platform/smoke/validate";

describe("agent set arguments", () => {
  it("defaults to a full run with one build", () => {
    expect(parseAgentArgs([])).toEqual({ noBuild: false, list: false });
  });

  it("accepts both filters and independent runner options in any order", () => {
    const args = ["--case", "quit", "--list", "--out", "a dir", "--no-build", "--agent", "added"];
    expect(parseAgentArgs(args)).toEqual({
      agent: "added", case: "quit", list: true, noBuild: true, out: "a dir",
    });
  });

  it.each(["--case", "--agent", "--out"])("rejects missing values for %s", (flag) => {
    expect(() => parseAgentArgs([flag])).toThrow(flag);
    expect(() => parseAgentArgs([flag, "--list"])).toThrow(flag);
  });

  it("rejects unknown options", () => {
    expect(() => parseAgentArgs(["--real-agents"])).toThrow("--real-agents");
  });
});

describe("agent set runner with a simulated child process", () => {
  it("lists a filtered plan without writing files or calling the child", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-list-"));
    const out = join(dir, "unused");
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    const child = vi.fn();
    try {
      runSet(parseAgentArgs(["--list", "--agent", "grok", "--case", "quit", "--out", out]), child);
      expect(print).toHaveBeenCalledTimes(1);
      expect(print).toHaveBeenCalledWith("grok", "quit", "agent-grok-quit-a", "agent-grok-quit-b --keep-data");
      expect(child).not.toHaveBeenCalled();
      expect(existsSync(out)).toBe(false);
    } finally {
      print.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes valid scripts first, builds once, keeps only quit-b data and collects timings", () => {
    const out = mkdtempSync(join(tmpdir(), "agent-set-"));
    const calls: string[] = [];
    try {
      const result = runSet(parseAgentArgs(["--out", out]), (args: string[]) => {
        const [path, flag, dir, ...options] = args;
        const raw = JSON.parse(readFileSync(path, "utf8"));
        const script = parseSmokeScript(raw);
        const { name, steps } = script;
        expect(flag).toBe("--out");
        expect(dir).toBe(join(out, name));
        expect(options.includes("--no-build")).toBe(calls.length > 0);
        expect(options.includes("--keep-data")).toBe(name.endsWith("-quit-b"));
        if (name.endsWith("-quit-a")) {
          expect(steps.at(-1)).toEqual({ do: "quit", save: true });
        }
        if (name.endsWith("-quit-b")) {
          expect(script.seed).toBeUndefined();
          expect(raw.project.from).toBe(calls.at(-1));
        }
        if (!calls.length) {
          expect(readFileSync(join(out, "scripts", "agent-added-hung.json"), "utf8")).toContain("deaf-stop-to-idle");
          writeFileSync(join(dir, "result.json"), JSON.stringify({ timings: { "stop-to-idle-1": 125 } }));
        }
        calls.push(name);
        return 0;
      });
      expect(result.ok).toBe(true);
      expect(result.rows).toHaveLength(24);
      expect(calls).toHaveLength(30);
      expect(JSON.parse(readFileSync(join(out, "summary.json"), "utf8")).rows[0].timings)
        .toEqual({ "stop-to-idle-1": 125 });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("skips reopening after a failed quit, continues the set and respects --no-build", () => {
    const out = mkdtempSync(join(tmpdir(), "agent-set-"));
    const calls: string[] = [];
    try {
      const options = parseAgentArgs(["--agent", "added", "--no-build", "--out", out]);
      const result = runSet(options, (args: string[]) => {
        expect(args).toContain("--no-build");
        const name = JSON.parse(readFileSync(args[0], "utf8")).name;
        calls.push(name);
        return name.endsWith("-quit-a") ? 1 : 0;
      });
      expect(calls).toEqual(["agent-added-stop", "agent-added-queue", "agent-added-quit-a", "agent-added-hung"]);
      expect(result.ok).toBe(false);
      expect(result.problems).toHaveLength(1);
      expect(result.rows[2]).toMatchObject({ case: "quit", state: "fail" });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
