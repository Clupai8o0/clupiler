import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addedAgentCan,
  addedAgentName,
  addedHarnessId,
  isAddedHarness,
  nameAddedAgents,
  readAddedAgent,
  setAddedAgents,
  subscribeAddedAgents,
  type AddedAgent,
} from "./addedAgents";
import { everyHarness, HARNESSES, harnessLabel, harnessTitle, isKnownHarness } from "./session";
import { allModels, applyHarnessModels, defaultModelId, findModel, modelsFor, resetHarnessModelOverlays } from "./models";

const agent: AddedAgent = { id: "acp-made-up", name: "Made Up", command: "made-up", args: ["acp"], env: [] };

afterEach(() => setAddedAgents([]));

describe("added agent ids", () => {
  it("accepts acp- and a short name", () => {
    expect(["acp-goose", "acp-kimi-code", "acp-a", "acp-2"].every(isAddedHarness)).toBe(true);
    expect(["goose", "acp-", "acp--a", "acp-a-", "acp-A", "acp:goose", "acp-a/b", `acp-${"a".repeat(49)}`, 1, null].some(isAddedHarness)).toBe(false);
  });

  it("never reuses one", () => {
    expect(addedHarnessId("Kimi Code!", [])).toBe("acp-kimi-code");
    expect(addedHarnessId("Kimi Code", ["acp-kimi-code", "acp-kimi-code-2"])).toBe("acp-kimi-code-3");
    expect(addedHarnessId("你好", [])).toBe("acp-agent");
    expect(isAddedHarness(addedHarnessId("x".repeat(200), []))).toBe(true);
  });
});

describe("an agent no code names", () => {
  it("joins the menu after the built-in ones, and leaves it again", () => {
    const changed = vi.fn();
    const stop = subscribeAddedAgents(changed);
    setAddedAgents([agent]);
    expect(everyHarness()).toEqual([...HARNESSES, "acp-made-up"]);
    expect(modelsFor("acp-made-up")).toEqual([{ id: "acp-made-up:default", harness: "acp-made-up", name: "Default" }]);
    expect(modelsFor("acp-made-up")).toBe(modelsFor("acp-made-up"));
    expect(allModels().some((model) => model.harness === "acp-made-up")).toBe(true);
    expect(findModel(defaultModelId("acp-made-up"))?.name).toBe("Default");
    setAddedAgents([]);
    expect(everyHarness()).toEqual(HARNESSES);
    expect(findModel("acp-made-up:default")).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
  });

  it("is named by this computer, then another one, then its id", () => {
    expect(isKnownHarness("acp-other-one")).toBe(true);
    expect(harnessTitle("acp-other-one")).toBe("Other One");
    nameAddedAgents([{ id: "acp-other-one", name: "Their Agent" }, { id: "claude", name: "Not Claude" }]);
    expect(harnessTitle("acp-other-one")).toBe("Their Agent");
    setAddedAgents([{ ...agent, id: "acp-other-one", name: "My Agent" }]);
    expect(addedAgentName("acp-other-one")).toBe("My Agent");
    expect(harnessLabel("acp-other-one")).toBe("My Agent");
    expect(harnessTitle("claude")).not.toBe("Not Claude");
  });
});

describe("reading an added agent", () => {
  it("keeps what a person approved", () => {
    const full = { ...agent, env: ["GOOSE_KEY"], vars: { NO_UPDATE: "1" }, registry: { id: "goose", version: "1.64.0" } };
    expect(readAddedAgent({ ...full, extra: "dropped" })).toEqual(full);
    for (const command of ["/usr/local/bin/goose", "~/bin/goose", "C:\\tools\\goose.exe", "goose"]) {
      expect(readAddedAgent({ ...agent, command }).command).toBe(command);
    }
  });

  it.each([
    ["a built-in id", { id: "claude" }],
    ["no name", { name: " " }],
    ["a path a project controls", { command: "./goose" }],
    ["a path a project controls", { command: "bin/goose" }],
    ["an option for a command", { command: "-c" }],
    ["a whole command line", { command: "goose acp" }],
    ["a second line", { command: "goose\nrm" }],
    ["arguments in one text", { args: "acp" }],
    ["a hidden character", { args: ["a\u0000b"] }],
    ["our own secrets", { env: ["MONOCODE_APP_TOKEN"] }],
    ["the engine's vault token", { env: ["op_service_account_token"] }],
    ["a way to load code", { env: ["NODE_OPTIONS"] }],
    ["a value for a name", { env: ["KEY=value"] }],
    ["our own settings", { vars: { MONOCODE_HOST: "1" } }],
    ["unreadable settings", { vars: "x" }],
  ])("refuses %s", (_, change) => {
    expect(() => readAddedAgent({ ...agent, ...change })).toThrow();
  });
});

describe("what an agent can do", () => {
  afterEach(() => resetHarnessModelOverlays());

  it("comes from its model list, and is no until the agent says so", () => {
    expect(addedAgentCan("acp-made-up", "images")).toBe(false);
    applyHarnessModels("acp-made-up", [
      { id: "acp-made-up:one", harness: "acp-made-up", name: "One", can: ["images"] },
    ]);
    expect(addedAgentCan("acp-made-up", "images")).toBe(true);
    expect(addedAgentCan("acp-made-up", "plan")).toBe(false);
    applyHarnessModels("acp-made-up", [{ id: "acp-made-up:one", harness: "acp-made-up", name: "One" }]);
    expect(addedAgentCan("acp-made-up", "images")).toBe(false);
  });
});
