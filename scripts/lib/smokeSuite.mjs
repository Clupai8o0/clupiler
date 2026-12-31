export function parseSuiteArgs(argv) {
  const options = { short: false, noBuild: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--short") {
      options.short = true;
    } else if (flag === "--list") {
      options.list = true;
    } else if (flag === "--no-build") {
      options.noBuild = true;
    } else if (["--from", "--only", "--out"].includes(flag)) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      if (flag === "--only") {
        options.only = value.split(",").map((name) => name.trim());
        if (options.only.includes("")) {
          throw new Error("--only requires comma-separated script names");
        }
      } else {
        options[flag.slice(2)] = value;
      }
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return options;
}

// Both possible first parts (X-a or X) sort before X-b. Append later
// parts there so an intervening script cannot wipe the chain's data.
function scriptGroups(names) {
  const groups = new Map();
  for (const name of [...names].sort()) {
    const base = /^(.+)-[b-z]$/.exec(name)?.[1];
    const first = base && (groups.get(`${base}-a`) ?? groups.get(base));
    if (first) {
      first.chain = base;
      first.parts.push(name);
    } else {
      groups.set(name, { parts: [name] });
    }
  }
  return [...groups.values()];
}

export function suiteRuns(names, suite, options = {}) {
  const { from, only, short } = options;
  for (const name of [from, ...(only ?? [])]) {
    if (name !== undefined && !names.includes(name)) {
      throw new Error(`Unknown smoke script: ${name}`);
    }
  }
  // A skipped script named outright would otherwise be left out without a word.
  for (const name of [from, ...(only ?? [])]) {
    if (name !== undefined && Object.hasOwn(suite.skip, name)) {
      throw new Error(`${name} is skipped: ${suite.skip[name]}`);
    }
  }
  const runs = [];
  let started = from === undefined;
  for (const { chain, parts } of scriptGroups(names)) {
    if (!started && !parts.includes(from)) {
      continue;
    }
    started = true;
    // Each filter selects a prefix through its last requested part.
    let count = parts.length;
    for (const filter of [short && suite.short, only]) {
      if (filter) {
        count = Math.min(count, parts.findLastIndex((name) => filter.includes(name)) + 1);
      }
    }
    for (const [index, name] of parts.slice(0, count).entries()) {
      if (!Object.hasOwn(suite.skip, name)) {
        runs.push({ name, keepData: index > 0, chain });
      }
    }
  }
  // A selection that runs nothing must not read as a pass.
  if (!runs.length) {
    throw new Error("These options select no smoke script to run.");
  }
  return runs;
}

export function suiteProblems(names, suite) {
  const problems = [];
  for (const name of names) {
    if (!name || name === "." || name === "..") {
      problems.push(`${name}.json needs a script name with its own proof folder.`);
    }
  }
  for (const name of suite.short) {
    if (!names.includes(name)) {
      problems.push(`The short list names a missing script: ${name}.`);
    }
    if (Object.hasOwn(suite.skip, name)) {
      problems.push(`${name} is both in the short list and skipped.`);
    }
  }
  for (const list of ["skip", "known"]) {
    for (const [name, reason] of Object.entries(suite[list])) {
      if (!names.includes(name)) {
        problems.push(`The ${list} list names a missing script: ${name}.`);
      }
      if (typeof reason !== "string" || !reason.trim()) {
        problems.push(`${name} needs a reason in ${list}.`);
      }
    }
  }
  for (const { chain, parts } of scriptGroups(names)) {
    if (!chain) {
      continue;
    }
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const last = letters.indexOf(parts.at(-1).at(-1));
    for (const letter of letters.slice(1, last)) {
      const name = `${chain}-${letter}`;
      if (!parts.includes(name)) {
        problems.push(`The ${chain} chain is missing ${name}.`);
      }
    }
    const skipped = parts.filter((name) => Object.hasOwn(suite.skip, name));
    if (skipped.length && skipped.length !== parts.length) {
      problems.push(`Only part of the ${chain} chain is skipped. Skip all of it or none of it.`);
    }
  }
  return problems;
}

export function partStatus({ exit, result, skipsItself, launched }) {
  if (exit !== 0) {
    return "failed";
  }
  // A script that got as far as the app did not skip itself: no result is a failure.
  if (result === undefined && skipsItself && !launched) {
    return "skipped";
  }
  return result?.ok === true ? "passed" : "failed";
}

export function suiteVerdict(suite, results) {
  const problems = [];
  const rows = results.map(({ name, status }) => {
    if (status === "skipped" || status === "not run") {
      return { name, state: status };
    }
    const passed = status === "passed";
    if (Object.hasOwn(suite.known, name)) {
      if (passed) {
        problems.push(`${name} passed. Remove it from known in suite.json.`);
      }
      return { name, state: passed ? "now passes" : "known failure", note: suite.known[name] };
    }
    if (!passed) {
      problems.push(`${name} failed`);
    }
    return { name, state: passed ? "pass" : "fail" };
  });
  return { ok: problems.length === 0, rows, problems };
}
