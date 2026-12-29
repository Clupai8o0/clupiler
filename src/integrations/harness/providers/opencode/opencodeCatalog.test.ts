import { beforeEach, expect, it, vi } from "vitest";
import { defaultModelId, modelsFor, setHarnessModels } from "../../../../features/sessions/model/models";
import { dropOpenCodeProviderModels } from "./opencodeCatalog";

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
