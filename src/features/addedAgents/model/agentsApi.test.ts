import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { remoteRequest } from "../../connections/model/connections";
import { macAgents, machineAgents } from "./agentsApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../connections/model/connections", () => ({ remoteRequest: vi.fn() }));

const kimi = { id: "acp-kimi", name: "Kimi", command: "kimi", args: ["acp"], env: [] };
const gone = { ...kimi, id: "acp-gone", name: "Gone", command: "gone" };

beforeEach(() => vi.resetAllMocks());

it("reads this computer's list, skips an entry it can't read, and says which program is gone", async () => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "agents_list") {
      return [kimi, { id: "claude", name: "Not yours" }, gone];
    }
    expect(args).toEqual({ commands: ["kimi", "gone"] });
    return ["/bin/kimi", null];
  });
  const list = await macAgents.list();
  expect(list.agents.map(({ id }) => id)).toEqual(["acp-kimi", "acp-gone"]);
  expect(list.unavailable).toEqual({ "acp-gone": "Its program isn't on this computer any more." });
});

it("doesn't look for programs when the list is empty", async () => {
  vi.mocked(invoke).mockResolvedValue([]);
  expect(await macAgents.list()).toEqual({ agents: [], unavailable: {} });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("asks another computer about its own list and programs", async () => {
  vi.mocked(remoteRequest).mockImplementation(async (_machine, method, params) =>
    method === "agents.check"
      ? { path: (params as { command: string }).command === "kimi" ? "/bin/kimi" : null }
      : { agents: [kimi], unavailable: { "acp-kimi": "It isn't installed." } },
  );
  const api = machineAgents("box");
  expect((await api.list()).unavailable["acp-kimi"]).toBe("It isn't installed.");
  expect(await api.check(["kimi", "other"])).toEqual(["/bin/kimi", null]);
  await api.save(kimi as never);
  await api.remove("acp-kimi");
  expect(remoteRequest).toHaveBeenCalledWith("box", "agents.save", { agent: kimi });
  expect(remoteRequest).toHaveBeenCalledWith("box", "agents.remove", { id: "acp-kimi" });
});
