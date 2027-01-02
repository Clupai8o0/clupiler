import { beforeEach, expect, it, vi } from "vitest";
import { defaultModelId, modelsFor, setHarnessModels } from "../../../../features/sessions/model/models";
import { execChild } from "../../core/child";
import { dropOpenCodeProviderModels, refreshOpenCodeCatalog } from "./opencodeCatalog";

vi.mock("../../../../platform/tauri/fs", () => ({ homeDir: async () => "/home" }));
vi.mock("../../core/child", () => ({
  execChild: vi.fn(async () => ""),
  readOpenCodeState: async () => ({ names: {} }),
  resolveOpenCodeBinary: async () => ({ path: "opencode" }),
}));

const model = (provider: string, name: string) => ({
  id: `opencode:${provider}/${name}`,
  harness: "opencode" as const,
  name,
  nativeId: `${provider}/${name}`,
  provider: { id: provider, name: provider },
});

beforeEach(() => {
  vi.stubGlobal("localStorage", undefined);
});

it("takes a removed provider's models out of the menu, down to the last one", () => {
  setHarnessModels("opencode", [model("groq", "fast"), model("lab", "mini")]);
  dropOpenCodeProviderModels("groq");
  expect(modelsFor("opencode").map((item) => item.id)).toEqual(["opencode:lab/mini"]);
  dropOpenCodeProviderModels("lab");
  expect(modelsFor("opencode")).toEqual([]);
  expect(defaultModelId("opencode")).not.toBe("opencode:lab/mini");
});

it("keeps a removed provider out when an earlier look still had it and the next one finds nothing", async () => {
  let answer!: (models: string) => void;
  const early = new Promise<string>((resolve) => { answer = resolve; });
  let looks = 0;
  vi.mocked(execChild).mockImplementation(async (_path, args) => {
    if (args[0] === "--version") {
      return "1.15.0";
    }
    return args[0] === "models" && looks++ === 0 ? early : "";
  });
  setHarnessModels("opencode", [model("rented", "writer")]);
  const look = refreshOpenCodeCatalog();
  const dropped = dropOpenCodeProviderModels("rented");
  expect(modelsFor("opencode")).toEqual([]);
  answer(`rented/writer\n${JSON.stringify({ id: "writer", name: "writer", capabilities: { toolcall: true } })}\n`);
  await look;
  await dropped;
  expect(looks).toBe(2);
  expect(modelsFor("opencode")).toEqual([]);
});
