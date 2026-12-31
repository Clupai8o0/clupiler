import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
        }
        const timings = calls.length ? {} : { "stop-to-idle-1": 125 };
        writeFileSync(join(dir, "result.json"), JSON.stringify({ ok: true, timings }));
        calls.push(name);
        return 0;
      });
      expect(result.ok).toBe(true);
      expect(result.rows).toHaveLength(44);
      expect(calls).toHaveLength(55);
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
        const failed = name.endsWith("-quit-a");
        writeFileSync(join(args[2], "result.json"), JSON.stringify({ ok: !failed }));
        return failed ? 1 : 0;
      });
      expect(calls).toEqual(["agent-added-stop", "agent-added-queue", "agent-added-quit-a", "agent-added-hung"]);
      expect(result.ok).toBe(false);
      expect(result.problems).toHaveLength(1);
      expect(result.rows[2]).toMatchObject({ case: "quit", state: "fail" });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("keeps asking for a build until a part has left a result", () => {
    const out = mkdtempSync(join(tmpdir(), "agent-set-"));
    const builds: boolean[] = [];
    try {
      runSet(parseAgentArgs(["--agent", "added", "--out", out]), (args: string[]) => {
        builds.push(!args.includes("--no-build"));
        if (builds.length === 1) {
          // The build failed: nothing ran, nothing was written.
          return 1;
        }
        writeFileSync(join(args[2], "result.json"), JSON.stringify({ ok: true }));
        return 0;
      });
      expect(builds).toEqual([true, true, false, false, false]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("does not pass a part that ends cleanly without a result of its own saying it passed", () => {
    const out = mkdtempSync(join(tmpdir(), "agent-set-"));
    try {
      // A reused --out still holds the last run's passing results.
      for (const name of ["stop", "queue", "quit-a", "quit-b", "hung"]) {
        const dir = join(out, `agent-added-${name}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "result.json"), JSON.stringify({ ok: true, timings: { old: 1 } }));
      }
      const options = parseAgentArgs(["--agent", "added", "--no-build", "--out", out]);
      const result = runSet(options, (args: string[]) => {
        const name = JSON.parse(readFileSync(args[0], "utf8")).name;
        if (name.endsWith("-queue")) {
          // The app's own checks failed, though the process ended cleanly.
          writeFileSync(join(args[2], "result.json"), JSON.stringify({ ok: false, timings: { late: 2 } }));
        } else if (name.endsWith("-hung")) {
          writeFileSync(join(args[2], "result.json"), JSON.stringify({ ok: true, timings: { fresh: 3 } }));
        }
        // stop and quit-a write nothing: the app left before it finished.
        return 0;
      });
      expect(result.rows.map((row: { state: string }) => row.state)).toEqual(["fail", "fail", "fail", "pass"]);
      expect(result.rows.map((row: { timings: unknown }) => row.timings)).toEqual([{}, { late: 2 }, {}, { fresh: 3 }]);
      expect(result.ok).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
