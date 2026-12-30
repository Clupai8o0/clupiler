import { emit, listen } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { probeHarnessAvailability } from "../../../integrations/harness/core/availability";
import { discoverAcpModels } from "../../../integrations/harness/providers/acp/acpCatalog";
import { addedAgents, readAddedAgent, setAddedAgents } from "../../sessions/model/addedAgents";
import { localEngineStatus } from "../../connections/model/localEngine";
import { modelsFor, setHarnessModels } from "../../sessions/model/models";
import {
  addedAgentsChanged,
  copyToLocalEngine,
  engineBehind,
  loadAddedAgents,
  readAgentModels,
  subscribeEngineBehind,
  watchAddedAgents,
} from "./addedAgentsSync";
import { approvedAgents, machineAgents } from "./agentsApi";

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {}),
}));
vi.mock("../../../integrations/harness/core/availability", () => ({
  probeHarnessAvailability: vi.fn(async () => {}),
}));
vi.mock("../../../integrations/harness/providers/acp/acpCatalog", () => ({
  discoverAcpModels: vi.fn(),
}));
vi.mock("../../connections/model/localEngine", async (original) => ({
  ...(await original<typeof import("../../connections/model/localEngine")>()),
  localEngineStatus: vi.fn(),
}));
vi.mock("./agentsApi", () => ({ approvedAgents: vi.fn(), machineAgents: vi.fn() }));

const agent = (slug: string, more = {}) =>
  readAddedAgent({ id: `acp-${slug}`, name: slug, command: slug, args: [], env: [], ...more });
const model = (slug: string) => ({
  id: `acp-${slug}:default`,
  harness: `acp-${slug}` as const,
  name: "Default",
  nativeId: "default",
});
const engine = { list: vi.fn(), save: vi.fn(), remove: vi.fn(), check: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  engine.list.mockResolvedValue({ agents: [], unavailable: {} });
  engine.save.mockResolvedValue({ agents: [], unavailable: {} });
  engine.remove.mockResolvedValue({ agents: [], unavailable: {} });
  vi.mocked(machineAgents).mockReturnValue(engine);
  vi.mocked(approvedAgents).mockResolvedValue([]);
  vi.mocked(localEngineStatus).mockResolvedValue({ state: "running", machineId: "local-engine" });
});
afterEach(() => {
  vi.useRealTimers();
  setAddedAgents([]);
});

it("loads the list, and drops the models of an agent that is gone", async () => {
  vi.mocked(approvedAgents).mockResolvedValue([agent("one"), agent("two")]);
  await loadAddedAgents();
  setHarnessModels("acp-one", [model("one")]);
  setHarnessModels("acp-two", [model("two")]);
  vi.mocked(approvedAgents).mockResolvedValue([agent("two")]);
  await loadAddedAgents();
  expect(addedAgents().map(({ id }) => id)).toEqual(["acp-two"]);
  expect(modelsFor("acp-one")).toEqual([]);
  expect(modelsFor("acp-two")).toHaveLength(1);
});

it("drops the models of an agent that starts with another command now, not of a renamed one", async () => {
  vi.mocked(approvedAgents).mockResolvedValue([agent("one"), agent("two")]);
  await loadAddedAgents();
  setHarnessModels("acp-one", [model("one")]);
  setHarnessModels("acp-two", [model("two")]);
  vi.mocked(approvedAgents).mockResolvedValue([agent("one", { args: ["new"] }), agent("two", { name: "Second" })]);
  await loadAddedAgents();
  expect(modelsFor("acp-one")[0]?.nativeId).toBeUndefined();
  expect(modelsFor("acp-two")).toEqual([model("two")]);
});

it("puts the agent's own models in the menu", async () => {
  setAddedAgents([agent("one")]);
  vi.mocked(discoverAcpModels).mockResolvedValue([model("one")]);
  expect(await readAgentModels("acp-one")).toBe(1);
  expect(modelsFor("acp-one")).toHaveLength(1);
});

it("makes the background engine's list the same as this one, touching only what differs", async () => {
  vi.mocked(approvedAgents).mockResolvedValue([
    agent("same", { vars: { A: "1", B: "2" } }),
    agent("changed", { args: ["new"] }),
    agent("new"),
  ]);
  engine.list.mockResolvedValue({
    agents: [agent("same", { vars: { B: "2", A: "1" } }), agent("changed"), agent("old")],
    unavailable: {},
  });
  await copyToLocalEngine();
  expect(engine.remove.mock.calls).toEqual([["acp-old"]]);
  expect(engine.save.mock.calls.map(([entry]) => entry.id)).toEqual(["acp-changed", "acp-new"]);
});

it.each(["off", "too old"])("goes on when the engine is %s, and tries again when it starts", async (why) => {
  vi.useFakeTimers();
  vi.mocked(approvedAgents).mockResolvedValue([agent("one")]);
  if (why === "off") {
    vi.mocked(localEngineStatus).mockResolvedValue({ state: "off", machineId: "local-engine" });
  }
  engine.list.mockRejectedValue(new Error(why === "off" ? "Not connected" : "Unsupported host method"));
  await copyToLocalEngine();
  await copyToLocalEngine();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(engine.list).toHaveBeenCalledTimes(2);
  expect(engineBehind()).toBe(false);
  engine.list.mockResolvedValue({ agents: [], unavailable: {} });
  await copyToLocalEngine();
  expect(engine.save).toHaveBeenCalledTimes(1);
});

it("keeps trying to remove an agent from a running engine, and says it is behind meanwhile", async () => {
  vi.useFakeTimers();
  const heard = vi.fn();
  const stop = subscribeEngineBehind(heard);
  engine.list.mockResolvedValue({ agents: [agent("old")], unavailable: {} });
  engine.remove.mockRejectedValueOnce(new Error("Timed out")).mockRejectedValueOnce(new Error("Timed out"));
  await copyToLocalEngine();
  expect(engineBehind()).toBe(false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(engine.remove).toHaveBeenCalledTimes(2);
  expect(engineBehind()).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(engine.remove).toHaveBeenCalledTimes(3);
  expect(engineBehind()).toBe(false);
  expect(heard).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(engine.remove).toHaveBeenCalledTimes(3);
  stop();
});

it("does not bring back an agent that another window removed during the copy", async () => {
  let theirs = [] as ReturnType<typeof agent>[];
  engine.list.mockImplementation(async () => ({ agents: theirs, unavailable: {} }));
  engine.save.mockImplementation(async (entry) => {
    theirs = [entry];
  });
  engine.remove.mockImplementation(async () => {
    theirs = [];
  });
  vi.mocked(approvedAgents).mockResolvedValueOnce([agent("one")]).mockResolvedValue([]);
  await copyToLocalEngine();
  expect(engine.save).toHaveBeenCalledTimes(1);
  expect(theirs).toEqual([]);
});

it("keeps trying when the engine doesn't say whether it runs", async () => {
  vi.useFakeTimers();
  vi.mocked(localEngineStatus).mockRejectedValue(new Error("busy"));
  engine.list.mockRejectedValue(new Error("Timed out"));
  await copyToLocalEngine();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(engine.list).toHaveBeenCalledTimes(2);
  expect(engineBehind()).toBe(true);
  engine.list.mockResolvedValue({ agents: [], unavailable: {} });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(engineBehind()).toBe(false);
});

it("copies from one window at a time", async () => {
  const turns: string[] = [];
  vi.stubGlobal("navigator", {
    locks: {
      request: async (name: string, _: unknown, work: () => Promise<void>) => {
        turns.push(name);
        await work();
      },
    },
  });
  try {
    await copyToLocalEngine();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(turns).toEqual(["monocode:added-agents-copy"]);
  expect(engine.list).toHaveBeenCalledTimes(1);
});

it("does not let a late answer bring back an agent that another window removed", async () => {
  let answer = (_: ReturnType<typeof agent>[]) => {};
  vi.mocked(approvedAgents)
    .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }))
    .mockResolvedValue([]);
  const slow = loadAddedAgents();
  await loadAddedAgents();
  answer([agent("one")]);
  await slow;
  expect(addedAgents()).toEqual([]);
  // This window saved a new name while the other one removed the agent.
  await addedAgentsChanged([agent("one", { name: "First" })]);
  expect(addedAgents()).toEqual([]);
});

it("ignores a read from before a removal here, also when the next one fails", async () => {
  let answer = (_: ReturnType<typeof agent>[]) => {};
  vi.mocked(approvedAgents)
    .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }))
    .mockRejectedValue(new Error("can't read the list"));
  const slow = loadAddedAgents();
  const removed = addedAgentsChanged([]);
  answer([agent("one")]);
  await Promise.all([slow, removed]);
  expect(addedAgents()).toEqual([]);
});

it("tells the other windows, and doesn't answer its own message", async () => {
  watchAddedAgents();
  vi.mocked(approvedAgents).mockResolvedValue([agent("one")]);
  await addedAgentsChanged([agent("one")]);
  expect(addedAgents()).toHaveLength(1);
  expect(probeHarnessAvailability).toHaveBeenLastCalledWith({ force: true });
  const payload = vi.mocked(emit).mock.calls[0]![1] as { source: string };
  const heard = vi.mocked(listen).mock.calls[0]![1] as (event: unknown) => void;
  vi.mocked(approvedAgents).mockClear();
  heard({ payload });
  expect(approvedAgents).not.toHaveBeenCalled();
  heard({ payload: { source: "another window" } });
  expect(approvedAgents).toHaveBeenCalledTimes(1);
});
