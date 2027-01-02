import { describe, expect, it } from "vitest";
import {
  expandRepo,
  assertSmokeDataPath,
  openCodeFolders,
  parseSmokeArgs,
  smokeDataPaths,
} from "../../../scripts/smoke-lib.mjs";

describe("smoke runner helpers", () => {
  it("refuses deleting paths that are not smoke data", () => {
    expect(() => assertSmokeDataPath("/tmp/com.monocode.next")).toThrow(
      /refusing unsafe data path/,
    );
    expect(() =>
      assertSmokeDataPath("/Users/me/Library/Caches/com.monocode.smoke"),
    ).not.toThrow();
  });

  it("keeps a run that rents a model out of the real OpenCode settings", () => {
    const runpod = { MONOCODE_RUNPOD_API_BASE: "http://127.0.0.1:43871/v2" };
    expect(openCodeFolders(runpod, "/tmp/p")).toEqual({
      XDG_CONFIG_HOME: "/tmp/p-oc/config",
      XDG_DATA_HOME: "/tmp/p-oc/data",
      XDG_STATE_HOME: "/tmp/p-oc/state",
      XDG_CACHE_HOME: "/tmp/p-oc/cache",
    });
    expect(openCodeFolders(runpod, null).XDG_CONFIG_HOME).toMatch(/monocode-smoke-oc-/);
    expect(openCodeFolders({}, "/tmp/p", true).XDG_CONFIG_HOME).toBe("/tmp/p-oc/config");
    expect(openCodeFolders({}, "/tmp/p")).toEqual({});
    expect(openCodeFolders(undefined, null)).toEqual({});
  });

  it("parses runner flags", () => {
    expect(
      parseSmokeArgs([
        "tests/smoke/hello.json",
        "--out",
        "/tmp/proof",
        "--keep-data",
      ]),
    ).toEqual({
      scriptPath: "tests/smoke/hello.json",
      outDir: "/tmp/proof",
      noBuild: false,
      keepData: true,
      realAgents: false,
      project: undefined,
    });
  });

  it("lists smoke data directories under the home folder", () => {
    const paths = smokeDataPaths("/Users/demo");
    expect(paths.every((path) => path.endsWith("com.monocode.smoke"))).toBe(
      true,
    );
    expect(paths).toHaveLength(3);
  });
});

describe("expandRepo", () => {
  it("fills the repo path and refuses paths that need escaping", () => {
    expect(expandRepo('{"p":"{{repo}}/a"}', "/x/y")).toBe('{"p":"/x/y/a"}');
    expect(expandRepo("{{repoName}}", "/x/y")).toBe("y");
    expect(() => expandRepo("{{repo}}", '/x/"y')).toThrow(/quotes/);
  });
});
