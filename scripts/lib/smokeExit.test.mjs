import { describe, expect, it } from "vitest";
import { resolveSmokeExitCode } from "./smokeExit.mjs";

describe("smoke script exit codes", () => {
  const killScript = {
    name: "kill",
    steps: [{ do: "wait", ms: 1 }, { do: "quit", kill: true }],
  };
  const quitScript = { name: "quit", steps: [{ do: "quit" }] };
  const ok = { ok: true };

  it("passes a kill-ended run when the last step is a kill quit and the result was ok", () => {
    expect(
      resolveSmokeExitCode({
        script: killScript,
        code: null,
        signal: "SIGKILL",
        result: ok,
      }),
    ).toBe(0);
    expect(
      resolveSmokeExitCode({
        script: killScript,
        code: 137,
        signal: null,
        result: ok,
      }),
    ).toBe(0);
  });

  it("fails any other signal death", () => {
    expect(
      resolveSmokeExitCode({
        script: killScript,
        code: null,
        signal: "SIGTERM",
        result: ok,
      }),
    ).toBe(1);
    expect(
      resolveSmokeExitCode({
        script: quitScript,
        code: null,
        signal: "SIGKILL",
        result: ok,
      }),
    ).toBe(1);
    expect(
      resolveSmokeExitCode({
        script: {
          name: "not-last",
          steps: [{ do: "quit", kill: true }, { do: "wait", ms: 1 }],
        },
        code: null,
        signal: "SIGKILL",
        result: ok,
      }),
    ).toBe(1);
  });

  it("fails a kill ending when the result is missing or not ok", () => {
    expect(
      resolveSmokeExitCode({
        script: killScript,
        code: null,
        signal: "SIGKILL",
        result: undefined,
      }),
    ).toBe(1);
    expect(
      resolveSmokeExitCode({
        script: killScript,
        code: null,
        signal: "SIGKILL",
        result: { ok: false },
      }),
    ).toBe(1);
    expect(
      resolveSmokeExitCode({
        script: killScript,
        code: 137,
        signal: null,
        result: { ok: false },
      }),
    ).toBe(137);
  });

  it("keeps normal exit codes", () => {
    expect(
      resolveSmokeExitCode({
        script: quitScript,
        code: 0,
        signal: null,
        result: ok,
      }),
    ).toBe(0);
    expect(
      resolveSmokeExitCode({
        script: quitScript,
        code: 1,
        signal: null,
        result: undefined,
      }),
    ).toBe(1);
  });
});
