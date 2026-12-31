import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSuiteArgs, partStatus, suiteProblems, suiteRuns, suiteVerdict } from "../../scripts/lib/smokeSuite.mjs";

const SMOKE = fileURLToPath(new URL("../smoke/", import.meta.url));

const names = ["hello", "quit-a", "quit-b", "quit-c", "stop", "zebra"];
const suite = { short: ["stop", "quit-b"], skip: { zebra: "needs a real account" }, known: {} };

describe("the runs the suite plans", () => {
  it("runs every script once, in name order, leaving out the skipped ones", () => {
    expect(suiteRuns(names, suite).map((run: { name: string }) => run.name)).toEqual([
      "hello",
      "quit-a",
      "quit-b",
      "quit-c",
      "stop",
    ]);
  });

  it("keeps the first part's data for the later parts of a chain, and only for them", () => {
    expect(suiteRuns(names, suite)).toEqual([
      { name: "hello", keepData: false, chain: undefined },
      { name: "quit-a", keepData: false, chain: "quit" },
      { name: "quit-b", keepData: true, chain: "quit" },
      { name: "quit-c", keepData: true, chain: "quit" },
      { name: "stop", keepData: false, chain: undefined },
    ]);
  });

  it("does not take a name that merely ends in a letter for a chain", () => {
    const runs = suiteRuns(["plan-b", "vitamin-c"], { short: [], skip: {}, known: {} });
    expect(runs).toEqual([
      { name: "plan-b", keepData: false, chain: undefined },
      { name: "vitamin-c", keepData: false, chain: undefined },
    ]);
  });

  it("takes a bare name as a chain's first part, and keeps the parts together", () => {
    const runs = suiteRuns(["ring", "ring-area", "ring-b", "ring-c"], { short: [], skip: {}, known: {} });
    expect(runs).toEqual([
      { name: "ring", keepData: false, chain: "ring" },
      { name: "ring-b", keepData: true, chain: "ring" },
      { name: "ring-c", keepData: true, chain: "ring" },
      { name: "ring-area", keepData: false, chain: undefined },
    ]);
  });

  it("runs the short list only, bringing the earlier parts of a chain with it", () => {
    expect(suiteRuns(names, suite, { short: true }).map((run: { name: string }) => run.name)).toEqual([
      "quit-a",
      "quit-b",
      "stop",
    ]);
  });

  it("can start from a script, or run only the ones named", () => {
    expect(suiteRuns(names, suite, { from: "quit-b" }).map((run: { name: string }) => run.name)).toEqual([
      "quit-a",
      "quit-b",
      "quit-c",
      "stop",
    ]);
    expect(suiteRuns(names, suite, { only: ["stop", "hello"] }).map((run: { name: string }) => run.name)).toEqual([
      "hello",
      "stop",
    ]);
  });

  it("refuses a name it does not know", () => {
    expect(() => suiteRuns(names, suite, { only: ["nope"] })).toThrow(/nope/);
    expect(() => suiteRuns(names, suite, { from: "nope" })).toThrow(/nope/);
  });

  it("refuses a skipped script named outright, with its reason, instead of leaving it out", () => {
    const skipped = Object.keys(suite.skip)[0];
    const reason = new RegExp(`${skipped} is skipped: `);
    expect(() => suiteRuns(names, suite, { only: ["hello", skipped] })).toThrow(reason);
    expect(() => suiteRuns(names, suite, { from: skipped })).toThrow(reason);
  });

  it("refuses options that select nothing, so an empty run cannot pass", () => {
    const outside = names.find((name: string) => !suite.short.includes(name) && !Object.hasOwn(suite.skip, name))!;
    expect(() => suiteRuns(names, suite, { short: true, only: [outside] })).toThrow(/select no smoke script/);
    expect(() => suiteRuns([], suite, {})).toThrow(/select no smoke script/);
  });
});

describe("faults in the list itself", () => {
  it("finds none in a sound list", () => {
    expect(suiteProblems(names, suite)).toEqual([]);
  });

  it("names a listed script that has no file", () => {
    const problems = suiteProblems(names, { ...suite, short: ["stop", "gone"] });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/gone/);
  });

  it("names a skipped or known script that has no file", () => {
    expect(suiteProblems(names, { ...suite, skip: { gone: "x" } })[0]).toMatch(/gone/);
    expect(suiteProblems(names, { ...suite, known: { gone: "x" } })[0]).toMatch(/gone/);
  });

  it("names a script that is both in the short list and skipped", () => {
    expect(suiteProblems(names, { ...suite, short: ["zebra"] })[0]).toMatch(/zebra/);
  });

  it("names a chain with a part missing", () => {
    expect(suiteProblems(["quit-a", "quit-c"], { short: [], skip: {}, known: {} })[0]).toMatch(/quit-b/);
  });

  it("names a chain that is only partly skipped", () => {
    const problems = suiteProblems(names, { ...suite, skip: { "quit-b": "flaky" } });
    expect(problems[0]).toMatch(/quit/);
  });

  it("wants a reason for every skip and every known failure", () => {
    expect(suiteProblems(names, { ...suite, skip: { zebra: " " } })[0]).toMatch(/zebra/);
    expect(suiteProblems(names, { ...suite, known: { hello: "" } })[0]).toMatch(/hello/);
  });
});

describe("the verdict on a finished suite", () => {
  const known = { ...suite, known: { hello: "bug 12" } };

  it("passes when everything passed", () => {
    const result = suiteVerdict(suite, [
      { name: "hello", status: "passed" },
      { name: "stop", status: "passed" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.rows.map((row: { state: string }) => row.state)).toEqual(["pass", "pass"]);
  });

  it("fails on a failure nobody listed, by name", () => {
    const result = suiteVerdict(suite, [{ name: "stop", status: "failed" }]);
    expect(result.ok).toBe(false);
    expect(result.rows[0].state).toBe("fail");
    expect(result.problems[0]).toMatch(/stop/);
  });

  it("lets a known failure fail, with its reason", () => {
    const result = suiteVerdict(known, [{ name: "hello", status: "failed" }]);
    expect(result.ok).toBe(true);
    expect(result.rows[0]).toMatchObject({ state: "known failure", note: "bug 12" });
  });

  it("fails when a known failure passes, so the list is cleaned up", () => {
    const result = suiteVerdict(known, [{ name: "hello", status: "passed" }]);
    expect(result.ok).toBe(false);
    expect(result.rows[0].state).toBe("now passes");
    expect(result.problems[0]).toMatch(/hello/);
  });

  it("does not count a script that skipped itself, or one left out after its chain broke", () => {
    const result = suiteVerdict(suite, [
      { name: "hello", status: "skipped" },
      { name: "quit-a", status: "failed" },
      { name: "quit-b", status: "not run" },
    ]);
    expect(result.rows.map((row: { state: string }) => row.state)).toEqual(["skipped", "fail", "not run"]);
    expect(result.problems).toHaveLength(1);
  });
});

describe("what one finished run counts as", () => {
  it("passes only on a clean exit with its own result saying ok", () => {
    expect(partStatus({ exit: 0, result: { ok: true }, skipsItself: false })).toBe("passed");
    expect(partStatus({ exit: 0, result: { ok: false }, skipsItself: false })).toBe("failed");
    expect(partStatus({ exit: 0, result: undefined, skipsItself: false })).toBe("failed");
    expect(partStatus({ exit: 1, result: { ok: true }, skipsItself: false })).toBe("failed");
    expect(partStatus({ exit: 124, result: undefined, skipsItself: false })).toBe("failed");
  });

  it("counts a script that needs real agents as skipped when it left cleanly with no result", () => {
    expect(partStatus({ exit: 0, result: undefined, skipsItself: true })).toBe("skipped");
    expect(partStatus({ exit: 1, result: undefined, skipsItself: true })).toBe("failed");
    expect(partStatus({ exit: 0, result: { ok: true }, skipsItself: true })).toBe("passed");
  });

  it("fails a script that started the app and left no result, even one that may skip itself", () => {
    expect(partStatus({ exit: 0, result: undefined, skipsItself: true, launched: true })).toBe("failed");
    expect(partStatus({ exit: 0, result: undefined, skipsItself: true, launched: false })).toBe("skipped");
  });
});

describe("the runner's arguments", () => {
  it("reads them", () => {
    expect(parseSuiteArgs(["--short", "--no-build", "--from", "quit-a", "--out", "/tmp/x"])).toEqual({
      short: true,
      noBuild: true,
      list: false,
      from: "quit-a",
      only: undefined,
      out: "/tmp/x",
    });
    expect(parseSuiteArgs(["--list", "--only", "stop,hello"])).toMatchObject({
      list: true,
      only: ["stop", "hello"],
    });
  });

  it("refuses one it does not know, and a flag with its value missing", () => {
    expect(() => parseSuiteArgs(["--fast"])).toThrow(/--fast/);
    expect(() => parseSuiteArgs(["--from"])).toThrow(/--from/);
  });
});

describe("the checked-in suite", () => {
  const files = readdirSync(SMOKE)
    .filter((file) => file.endsWith(".json") && file !== "suite.json")
    .map((file) => file.slice(0, -".json".length));
  const checkedIn = JSON.parse(readFileSync(`${SMOKE}suite.json`, "utf8"));

  it("has no faults", () => {
    expect(suiteProblems(files, checkedIn)).toEqual([]);
  });

  it("has a short form small enough to run before every merge", () => {
    const short = suiteRuns(files, checkedIn, { short: true });
    expect(short.length).toBeGreaterThanOrEqual(8);
    expect(short.length).toBeLessThanOrEqual(30);
  });

  it("keeps Stop, the queue and quit for Claude and Codex in the short form", () => {
    const short = suiteRuns(files, checkedIn, { short: true }).map((run: { name: string }) => run.name);
    expect(short).toEqual(
      expect.arrayContaining([
        "claude-stop",
        "codex-stop",
        "claude-queue",
        "codex-queue",
        "claude-quit-a",
        "claude-quit-b",
        "codex-quit-a",
        "codex-quit-b",
      ]),
    );
  });
});
