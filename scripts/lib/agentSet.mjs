export const CASES = ["stop", "queue", "quit", "hung"];
export const CASE_PARTS = {
  stop: ["stop"],
  queue: ["queue"],
  quit: ["quit-a", "quit-b"],
  hung: ["hung"],
};

export function parseAgentArgs(argv) {
  const options = { noBuild: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--list") {
      options.list = true;
    } else if (flag === "--no-build") {
      options.noBuild = true;
    } else if (["--agent", "--case", "--out"].includes(flag)) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      options[flag.slice(2)] = value;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return options;
}

function scriptName(agent, template) {
  return `agent-${agent}-${template}`;
}

export function expandTemplate(template, agent) {
  function variable(key) {
    if (!Object.hasOwn(agent.vars, key)) {
      throw new Error(`Missing ${key} for agent ${agent.id}`);
    }
    return agent.vars[key];
  }

  function fill(value) {
    if (typeof value === "string") {
      const whole = /^\{\{agent\.([^{}]+)\}\}$/.exec(value);
      if (whole) {
        return structuredClone(variable(whole[1]));
      }
      return value.replace(/\{\{agent\.([^{}]+)\}\}/g, (_, key) => variable(key));
    }
    if (Array.isArray(value)) {
      return value.map(fill);
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
    }
    return value;
  }

  const steps = template.steps.flatMap((step) => {
    if (!Object.hasOwn(step, "use")) {
      return [step];
    }
    if (step.use !== "pick") {
      throw new Error(`Unknown step marker: ${step.use}`);
    }
    return agent.pick ?? [];
  });
  return fill({
    ...template,
    name: scriptName(agent.id, template.name),
    seed: {
      ...template.seed,
      localStorage: { ...template.seed?.localStorage, ...agent.seed?.localStorage },
    },
    steps,
  });
}

export function planRuns(agents, filter = {}) {
  if (filter.agent !== undefined && !agents.some(({ id }) => id === filter.agent)) {
    throw new Error(`Unknown agent: ${filter.agent}`);
  }
  if (filter.case !== undefined && !CASES.includes(filter.case)) {
    throw new Error(`Unknown case: ${filter.case}`);
  }
  const selected = filter.agent === undefined ? agents : agents.filter(({ id }) => id === filter.agent);
  const cases = filter.case === undefined ? CASES : [filter.case];
  return selected.flatMap(({ id }) => cases.map((name) => ({
    agent: id,
    case: name,
    parts: CASE_PARTS[name].map((template) => ({
      template,
      name: scriptName(id, template),
      keepData: template === "quit-b",
    })),
  })));
}

export function verdict(agents, results) {
  const problems = [];
  const rows = results.map(({ agent, case: name, passed }) => {
    const note = agents.find(({ id }) => id === agent)?.knownGaps?.[name];
    if (note) {
      if (passed) {
        problems.push(`${agent} ${name} passed. Remove the closed gap from agents.json.`);
      }
      return { agent, case: name, state: passed ? "gap closed" : "known gap", note };
    }
    if (!passed) {
      problems.push(`${agent} ${name} failed`);
    }
    return { agent, case: name, state: passed ? "pass" : "fail" };
  });
  return { ok: problems.length === 0, rows, problems };
}
