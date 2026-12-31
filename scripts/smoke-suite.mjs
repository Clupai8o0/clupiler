#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSuiteArgs, partStatus, suiteProblems, suiteRuns, suiteVerdict } from "./lib/smokeSuite.mjs";
import { defaultOutDir } from "./smoke-lib.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "tests", "smoke");

function writeSummary(out, summary, finished = false) {
  // Readers always see a whole file. Until the last run is in it says so and is not ok,
  // so a suite that was cut short cannot read as a pass.
  const saved = finished ? { ...summary, finished } : { ...summary, ok: false, finished };
  const temp = join(out, `summary-${randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(saved, null, 2) + "\n", { flag: "wx" });
  renameSync(temp, join(out, "summary.json"));
}

function proofDir(out, name) {
  const dir = join(out, name);
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error(`Refusing to reuse a linked proof folder: ${dir}`);
  }
  return dir;
}

function resultFrom(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return undefined;
  }
}

function preparePart(run, out, noBuild) {
  const dir = proofDir(out, run.name);
  rmSync(join(dir, "result.json"), { force: true });
  // smoke.mjs writes this once it has decided to start the app; an old one would hide a skip.
  rmSync(join(dir, "script.json"), { force: true });
  // The host polls every request in this folder, including those from an older run.
  for (const file of readdirSync(dir)) {
    if (/^host-[\d-]+\.(req|res)\.json$/.test(file)) {
      rmSync(join(dir, file), { force: true });
    }
  }
  const path = join(source, `${run.name}.json`);
  const text = readFileSync(path, "utf8");
  const script = JSON.parse(text);
  const runner = text.includes("{{hub.") ? "scripts/phone-hub-smoke.mjs" : "scripts/smoke.mjs";
  const args = [path, "--out", dir];
  if (noBuild) {
    args.push("--no-build");
  }
  if (run.keepData) {
    args.push("--keep-data");
  }
  return { args, runner, dir, skipsItself: script?.realAgentsOnly || script?.realOpenCode };
}

export function runSuite(options, execute) {
  const names = readdirSync(source, { withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith(".json") && file.name !== "suite.json")
    .map((file) => file.name.slice(0, -".json".length));
  const suite = JSON.parse(readFileSync(join(source, "suite.json"), "utf8"));
  const problems = suiteProblems(names, suite);
  if (problems.length) {
    throw new Error(problems.join("\n"));
  }
  const plan = suiteRuns(names, suite, options);
  if (options.list) {
    for (const run of plan) {
      console.log(run.name + (run.keepData ? " --keep-data" : ""));
    }
    return;
  }

  const out = options.out ? resolve(options.out) : defaultOutDir("suite", root);
  mkdirSync(out, { recursive: true });
  const results = [];
  let summary = suiteVerdict(suite, results);
  writeSummary(out, summary);
  let noBuild = options.noBuild;
  const broken = new Set();
  for (const run of plan) {
    let status = "not run";
    if (!broken.has(run.chain)) {
      try {
        const { args, runner, dir, skipsItself } = preparePart(run, out, noBuild);
        const exit = execute(args, run.name, runner);
        // Only a run that got as far as the app proves the build is there.
        noBuild ||= existsSync(join(dir, "result.json"));
        const launched = existsSync(join(dir, "script.json"));
        status = partStatus({ exit, result: resultFrom(dir), skipsItself, launched });
      } catch (error) {
        console.error(run.name, error.message);
        status = "failed";
      }
      if (run.chain && status !== "passed") {
        broken.add(run.chain);
      }
    }
    results.push({ name: run.name, status });
    summary = suiteVerdict(suite, results);
    writeSummary(out, summary);
  }

  if (!options.short && !options.only && !options.from) {
    let passed = false;
    try {
      const args = ["--no-build", "--out", proofDir(out, "agent-set")];
      passed = execute(args, "agent-set", "scripts/smoke-agents.mjs") === 0;
    } catch (error) {
      console.error("agent-set", error.message);
    }
    summary.rows.push({ name: "agent-set", state: passed ? "pass" : "fail" });
    if (!passed) {
      summary.problems.push("agent set failed");
      summary.ok = false;
    }
  }
  summary = { ...summary, finished: true };
  writeSummary(out, summary, true);
  return summary;
}

// Older Node versions would silently skip both this entry point and the agent set.
if (import.meta.main === undefined && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error("Use Node 24 to run the smoke suite. This version lacks import.meta.main.");
  process.exitCode = 1;
}

if (import.meta.main) {
  function execute(args, name, runner) {
    // smoke.mjs records project.path here even when it receives --out.
    mkdirSync(dirname(defaultOutDir(name, root)), { recursive: true });
    const child = spawnSync(process.execPath, [runner, ...args], { cwd: root, stdio: "inherit" });
    if (child.error) {
      console.error(child.error.message);
    }
    return child.status;
  }

  try {
    const result = runSuite(parseSuiteArgs(process.argv.slice(2)), execute);
    if (result) {
      console.table(result.rows.filter((row) => row.state !== "pass"), ["name", "state", "note"]);
      for (const state of ["pass", "fail", "known failure", "now passes", "skipped", "not run"]) {
        console.log(state, result.rows.filter((row) => row.state === state).length);
      }
      for (const problem of result.problems) {
        console.error(problem);
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
