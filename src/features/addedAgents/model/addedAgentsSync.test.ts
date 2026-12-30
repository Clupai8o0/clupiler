import { emit, listen } from "@tauri-apps/api/event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { probeHarnessAvailability } from "../../../integrations/harness/core/availability";
import { discoverAcpModels } from "../../../integrations/harness/providers/acp/acpCatalog";
import { addedAgents, readAddedAgent, setAddedAgents } from "../../sessions/model/addedAgents";
import { modelsFor, setHarnessModels } from "../../sessions/model/models";
import {
  addedAgentsChanged,
  copyToLocalEngine,
  loadAddedAgents,
  readAgentModels,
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
});
afterEach(() => setAddedAgents([]));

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

it("goes on when the engine is off or too old, and tries again next time", async () => {
  vi.mocked(approvedAgents).mockResolvedValue([agent("one")]);
  engine.list.mockRejectedValueOnce(new Error("Unknown method agents.list"));
  await expect(copyToLocalEngine()).resolves.toBeUndefined();
  expect(engine.save).not.toHaveBeenCalled();
  await copyToLocalEngine();
  expect(engine.save).toHaveBeenCalledTimes(1);
});

it("tells the other windows, and doesn't answer its own message", async () => {
  watchAddedAgents();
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
