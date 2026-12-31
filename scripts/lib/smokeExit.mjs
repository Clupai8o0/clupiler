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
