function isKillQuit(script) {
  const steps = script?.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    return false;
  }
  const last = steps.at(-1);
  return last?.do === "quit" && last.kill === true;
}

export function resolveSmokeExitCode({ script, code, signal, result }) {
  const killQuit = isKillQuit(script) && result?.ok === true;
  if (signal) {
    return signal === "SIGKILL" && killQuit ? 0 : 1;
  }
  if (code === 137 && killQuit) {
    return 0;
  }
  return code ?? 1;
}

/**
 * Engines a killed app left behind: no parent any more, started from this
 * repo's build, serving one of the smoke data folders. `psText` is the output
 * of `ps -axo pid=,ppid=,command=`.
 */
export function leftoverEnginePids(psText, { enginePath, dataDirs }) {
  const pids = [];
  for (const line of psText.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match || match[2] !== "1") {
      continue;
    }
    const command = match[3];
    if (
      command.includes(`${enginePath} serve`) &&
      dataDirs.some((dir) => command.includes(`--data-dir ${dir}`))
    ) {
      pids.push(Number(match[1]));
    }
  }
  return pids;
}
