import { describe, expect, it } from "vitest";
import { leftoverEnginePids, resolveSmokeExitCode } from "./smokeExit.mjs";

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

describe("engines a killed app left behind", () => {
  const where = {
    enginePath: "/repo/build/host/monocode-host.mjs",
    dataDirs: ["/data/com.monocode.smoke"],
  };
  const engine = "/usr/bin/node /repo/build/host/monocode-host.mjs serve --data-dir /data/com.monocode.smoke/engine";

  it("finds only parentless engines of this repo that serve a smoke data folder", () => {
    const ps = [
      `  101     1 ${engine}`,
      `  102   900 ${engine}`,
      "  103     1 /usr/bin/node /other/build/host/monocode-host.mjs serve --data-dir /data/com.monocode.smoke/engine",
      "  104     1 /usr/bin/node /repo/build/host/monocode-host.mjs serve --data-dir /data/com.monocode.desktop/engine",
      "  105     1 /usr/bin/node /repo/build/host/monocode-host.mjs status",
      "garbage",
      "",
    ].join("\n");
    expect(leftoverEnginePids(ps, where)).toEqual([101]);
  });

  it("finds nothing in an empty list", () => {
    expect(leftoverEnginePids("", where)).toEqual([]);
  });
});
