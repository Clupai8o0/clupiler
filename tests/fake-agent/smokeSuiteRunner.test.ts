import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSuiteArgs, suiteProblems } from "../../scripts/lib/smokeSuite.mjs";
import { runSuite } from "../../scripts/smoke-suite.mjs";
import suite from "../smoke/suite.json";

// Simulated successes must stay independent of the real suite's known failures.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn((path: string, encoding: "utf8") => {
      if (basename(path) === "suite.json") {
        return JSON.stringify({ ...suite, known: {} });
      }
      return fs.readFileSync(path, encoding);
    }),
  };
});

function pass(args: string[]) {
  writeFileSync(join(args[2], "result.json"), JSON.stringify({ ok: true }));
  return 0;
}

describe("smoke suite with a simulated child process", () => {
  let out: string;

  function options(...flags: string[]) {
    return parseSuiteArgs(["--out", out, ...flags]);
  }

  function summary() {
    return JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
  }

  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "smoke-suite-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(out, { recursive: true, force: true });
  });

  it("lists a chain through the selected part without starting a child or writing proof", () => {
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    const child = vi.fn();
    const unused = join(out, "unused");
    runSuite(parseSuiteArgs(["--out", unused, "--list", "--only", "port-ring-places-b"]), child);
    expect(print.mock.calls).toEqual([["port-ring-places"], ["port-ring-places-b --keep-data"]]);
    expect(child).not.toHaveBeenCalled();
    expect(existsSync(unused)).toBe(false);
  });

  it("builds once, keeps only chain data, uses the hub wrapper and saves each verdict", () => {
    const calls: string[] = [];
    const result = runSuite(options("--only", "phone-hub,added-agents-b,hello"), (
      args: string[], name: string, runner: string,
    ) => {
      expect(runner).toBe(name === "phone-hub" ? "scripts/phone-hub-smoke.mjs" : "scripts/smoke.mjs");
      expect(basename(args[0])).toBe(`${name}.json`);
      expect(args.slice(1, 3)).toEqual(["--out", join(out, name)]);
      expect(args.includes("--no-build")).toBe(calls.length > 0);
      expect(args.includes("--keep-data")).toBe(name === "added-agents-b");
      if (calls.length) {
        expect(summary().rows).toEqual(calls.map((name) => ({ name, state: "pass" })));
      }
      calls.push(name);
      return pass(args);
    });
    expect(calls).toEqual(["added-agents", "added-agents-b", "hello", "phone-hub"]);
    expect(result.ok).toBe(true);
    expect(summary()).toEqual(result);
  });

  it("discards stale results, leaves the rest of a broken chain unrun and continues", () => {
    const first = join(out, "chaos-quit3-a");
    mkdirSync(first);
    writeFileSync(join(first, "result.json"), JSON.stringify({ ok: true }));
    const calls: string[] = [];
    const result = runSuite(options("--only", "chaos-quit3-d,hello", "--no-build"), (args: string[], name: string) => {
      expect(args).toContain("--no-build");
      calls.push(name);
      return name === "hello" ? pass(args) : 0;
    });
    expect(calls).toEqual(["chaos-quit3-a", "hello"]);
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(result.rows).toEqual([
      { name: "chaos-quit3-a", state: "fail" },
      { name: "chaos-quit3-b", state: "not run" },
      { name: "chaos-quit3-c", state: "not run" },
      { name: "chaos-quit3-d", state: "not run" },
      { name: "hello", state: "pass" },
    ]);
    expect(summary()).toEqual(result);
  });

  it("prevents the host from replaying old requests when reusing a proof folder", () => {
    const dir = join(out, "hello");
    mkdirSync(dir);
    for (const file of ["host-12-34.req.json", "host-12-34.res.json", "other.json"]) {
      writeFileSync(join(dir, file), "{}");
    }
    const result = runSuite(options("--only", "hello"), (args: string[]) => {
      expect(existsSync(join(dir, "host-12-34.req.json"))).toBe(false);
      expect(existsSync(join(dir, "host-12-34.res.json"))).toBe(false);
      expect(existsSync(join(dir, "other.json"))).toBe(true);
      return pass(args);
    });
    expect(result.ok).toBe(true);
  });

  it("does not follow a linked proof folder or overwrite a pre-existing temporary file", () => {
    const other = join(out, "other");
    mkdirSync(other);
    symlinkSync(other, join(out, "hello"), "junction");
    const proof = join(other, "result.json");
    const temp = join(out, "summary.json.tmp");
    writeFileSync(proof, "other proof");
    writeFileSync(temp, "other summary");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const child = vi.fn();
    const result = runSuite(options("--only", "hello"), child);
    expect(child).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(readFileSync(proof, "utf8")).toBe("other proof");
    expect(readFileSync(temp, "utf8")).toBe("other summary");
  });

  it("records a malformed script as failed and still runs unrelated scripts", () => {
    vi.mocked(readFileSync)
      .mockReturnValueOnce(JSON.stringify({ ...suite, known: {} }))
      .mockReturnValueOnce("{");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = runSuite(options("--only", "claude-quit-b,hello"), pass);
    expect(error).toHaveBeenCalled();
    expect(result.rows).toEqual([
      { name: "claude-quit-a", state: "fail" },
      { name: "claude-quit-b", state: "not run" },
      { name: "hello", state: "pass" },
    ]);
    expect(summary()).toEqual(result);
  });

  it("recognizes a clean skip for real agents and real OpenCode", () => {
    const result = runSuite(options("--only", "claude-real,model-providers"), () => 0);
    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([
      { name: "claude-real", state: "skipped" },
      { name: "model-providers", state: "skipped" },
    ]);
  });

  it("fails an OpenCode run that started the app and left without a result", () => {
    // An earlier run's script.json must not make a clean skip look like a launch either.
    mkdirSync(join(out, "claude-real"));
    writeFileSync(join(out, "claude-real", "script.json"), "{}");
    const result = runSuite(options("--only", "claude-real,model-providers"), (args: string[], name: string) => {
      if (name === "model-providers") {
        writeFileSync(join(args[2], "script.json"), "{}");
      }
      return 0;
    });
    expect(result.ok).toBe(false);
    expect(result.rows).toEqual([
      { name: "claude-real", state: "skipped" },
      { name: "model-providers", state: "fail" },
    ]);
  });

  it("says it is unfinished, and not ok, in the summary until the last run is in", () => {
    const during: Array<{ ok: boolean; finished: boolean }> = [];
    const result = runSuite(options("--only", "hello,mono-asks"), (args: string[]) => {
      during.push(summary());
      return pass(args);
    });
    expect(during.map(({ ok, finished }) => ({ ok, finished }))).toEqual([
      { ok: false, finished: false },
      { ok: false, finished: false },
    ]);
    expect(result).toMatchObject({ ok: true, finished: true });
    expect(summary()).toEqual(result);
  });

  it("refuses a selection that would run nothing instead of passing", () => {
    const child = vi.fn();
    expect(() => runSuite(options("--only", "phone-hub-ios"), child)).toThrow(/phone-hub-ios is skipped/);
    expect(() => runSuite(options("--short", "--only", "tidy"), child)).toThrow(/select no smoke script/);
    expect(child).not.toHaveBeenCalled();
  });

  it("keeps asking for a build until a run has left a result, so a failed build cannot pass on an old one", () => {
    const builds: boolean[] = [];
    const result = runSuite(options("--only", "claude-real,hello,mono-asks,needs-you"), (args: string[], name: string) => {
      builds.push(!args.includes("--no-build"));
      // The first skips itself before building; the second's build fails.
      return name === "claude-real" ? 0 : name === "hello" ? 1 : pass(args);
    });
    expect(builds).toEqual([true, true, true, false]);
    expect(result.rows.map((row: { state: string }) => row.state)).toEqual(["skipped", "fail", "pass", "pass"]);
  });

  it("fails a corrupt result even for OpenCode and does not rebuild", () => {
    const builds: boolean[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = runSuite(options("--only", "model-providers,mono-asks"), (args: string[], name: string) => {
      builds.push(!args.includes("--no-build"));
      if (name === "model-providers") {
        writeFileSync(join(args[2], "result.json"), "{");
        return 0;
      }
      return pass(args);
    });
    expect(builds).toEqual([true, false]);
    expect(result.rows).toEqual([
      { name: "model-providers", state: "fail" },
      { name: "mono-asks", state: "pass" },
    ]);
  });

  it("rejects filenames that would clean the output directory itself or its parent", () => {
    const empty = { short: [], skip: {}, known: {} };
    for (const name of ["", ".", ".."]) {
      expect(suiteProblems([name], empty)[0]).toContain(`${name}.json`);
    }
  });

  it("reports all list problems before starting any child", () => {
    vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify({
      short: ["gone"], skip: {}, known: { hello: " " },
    }));
    const child = vi.fn();
    expect(() => runSuite(options(), child)).toThrow(/gone[\s\S]*hello/);
    expect(child).not.toHaveBeenCalled();
  });

  it.each([0, 1])("runs the agent set last and records its exit code %i", (exit) => {
    const calls: string[] = [];
    const result = runSuite(options(), (args: string[], name: string, runner: string) => {
      calls.push(name);
      if (runner === "scripts/smoke-agents.mjs") {
        expect(args).toEqual(["--no-build", "--out", join(out, "agent-set")]);
        expect(summary().rows).toHaveLength(calls.length - 1);
        return exit;
      }
      return pass(args);
    });
    expect(calls.at(-1)).toBe("agent-set");
    expect(calls).not.toContain("phone-hub-ios");
    expect(calls).not.toContain("phone-hub-android");
    expect(result.rows.at(-1)).toEqual({ name: "agent-set", state: exit ? "fail" : "pass" });
    expect(result.ok).toBe(exit === 0);
    expect(result.problems).toEqual(exit ? ["agent set failed"] : []);
    expect(summary()).toEqual(result);
  });

  it("records an agent set failure if its proof folder cannot be created", () => {
    writeFileSync(join(out, "agent-set"), "already a file");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = runSuite(options(), pass);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(["agent set failed"]);
    expect(result.rows.at(-1)).toEqual({ name: "agent-set", state: "fail" });
    expect(summary()).toEqual(result);
  });

  it.each([["--short"], ["--only", "hello"], ["--from", "worktree-deleted-outside-codex"]])(
    "omits the agent set with %s", (...flags) => {
      const result = runSuite(options(...flags), (args: string[], name: string) => {
        expect(name).not.toBe("agent-set");
        return pass(args);
      });
      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.ok).toBe(true);
    },
  );
});
