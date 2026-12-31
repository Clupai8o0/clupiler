#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTemplate, parseAgentArgs, planRuns, verdict } from "./lib/agentSet.mjs";
import { defaultOutDir } from "./smoke-lib.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "tests", "smoke", "agent-set");

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

function writeScripts(dir, agents, plan) {
  mkdirSync(dir, { recursive: true });
  for (const run of plan) {
    const agent = agents.find(({ id }) => id === run.agent);
    for (const part of run.parts) {
      const template = readJson(join(source, `${part.template}.json`));
      const script = expandTemplate(template, agent);
      // Only a paired quit saves like a confirmed quit. Reopen that project
      // without re-seeding localStorage, which would reload the window.
      if (part.template === "quit-a") {
        script.steps.at(-1).save = true;
      }
      if (part.keepData) {
        delete script.seed;
        script.project = { from: run.parts[0].name };
      }
      writeJson(join(dir, `${part.name}.json`), script);
    }
  }
}

function smoke(args, name) {
  // Even with --out, smoke.mjs records project.path under the default proof directory.
  mkdirSync(dirname(defaultOutDir(name, root)), { recursive: true });
  const child = spawnSync(process.execPath, ["scripts/smoke.mjs", ...args], {
    cwd: root,
    stdio: "inherit",
  });
  if (child.error) {
    console.error(child.error.message);
  }
  return child.status;
}

/** What the run itself wrote; a run that left nothing did not finish its checks. */
function resultFrom(dir) {
  try {
    return readJson(join(dir, "result.json"));
  } catch {
    return undefined;
  }
}

export function runSet(options, execute) {
  const agents = readJson(join(source, "agents.json"));
  const plan = planRuns(agents, options);
  if (options.list) {
    for (const run of plan) {
      const parts = run.parts.map((part) => part.name + (part.keepData ? " --keep-data" : ""));
      console.log(run.agent, run.case, ...parts);
    }
    return;
  }

  const out = options.out ? resolve(options.out) : defaultOutDir("agent-set", root);
  const scripts = join(out, "scripts");
  writeScripts(scripts, agents, plan);
  let noBuild = options.noBuild;
  const results = plan.map((run) => {
    const timings = {};
    const passed = run.parts.every((part) => {
      const dir = join(out, part.name);
      mkdirSync(dir, { recursive: true });
      // A reused --out must not let an older result stand in for this run.
      rmSync(join(dir, "result.json"), { force: true });
      const args = [join(scripts, `${part.name}.json`), "--out", dir];
      if (noBuild) {
        args.push("--no-build");
      }
      if (part.keepData) {
        args.push("--keep-data");
      }
      const status = execute(args, part.name);
      const result = resultFrom(dir);
      // Only a run that got as far as the app proves the build is there.
      noBuild ||= result !== undefined;
      Object.assign(timings, result?.timings ?? {});
      // smoke.mjs passes on the app's exit code, which is 0 even when the app left early.
      return status === 0 && result?.ok === true;
    });
    return { agent: run.agent, case: run.case, passed, timings };
  });
  const summary = verdict(agents, results);
  summary.rows = summary.rows.map((row, i) => ({ ...row, timings: results[i].timings }));
  writeJson(join(out, "summary.json"), summary);
  return summary;
}

if (import.meta.main) {
  try {
    const result = runSet(parseAgentArgs(process.argv.slice(2)), smoke);
    if (result) {
      console.table(result.rows.map(({ agent, case: name, state, timings, note }) => ({
        agent,
        case: name,
        state,
        times: Object.entries(timings).map(([key, ms]) => `${key} ${ms} ms`).join(", "),
        note: note ?? "",
      })));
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
