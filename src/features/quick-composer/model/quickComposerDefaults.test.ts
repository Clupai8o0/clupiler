// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  loadCachedCatalogs,
  saveCatalog,
} from "../../sessions/model/catalogCache";
import { addedAgents, setAddedAgents } from "../../sessions/model/addedAgents";
import {
  defaultModelId,
  hydrateCachedCatalogs,
  loadLastModelChoice,
  modelsFor,
  resetHarnessModelOverlays,
  saveLastModelChoice,
  saveLastUsedModel,
  savePickerProviderVisible,
  setHarnessModels,
} from "../../sessions/model/models";
import {
  applyQuickCatalog,
  initialQuickChoice,
  liveQuickCatalog,
  resolveQuickModel,
} from "./quickComposer";
import {
  setProjectDefaultProvider,
  setProjectProviderHidden,
} from "../../sessions/model/projectProviders";

beforeEach(() => {
  localStorage.clear();
  resetHarnessModelOverlays();
});
afterEach(() => resetHarnessModelOverlays());

it("uses the configured Codex default instead of the last quick-composer model", () => {
  localStorage.setItem("monocode.quickComposerHarness", "cursor");
  localStorage.setItem("monocode.quickComposerModel", "cursor:composer-2.5");
  saveLastModelChoice("codex", "codex:gpt-5.6-luna");
  expect(initialQuickChoice()).toEqual({
    harness: "codex",
    model: "codex:gpt-5.6-luna",
  });
});

it("rereads the Providers default when opening another quick session", () => {
  saveLastModelChoice("cursor", "cursor:composer-2.5");
  expect(initialQuickChoice().harness).toBe("cursor");
  saveLastModelChoice("codex", "codex:gpt-5.6-luna");
  expect(initialQuickChoice()).toEqual({
    harness: "codex",
    model: "codex:gpt-5.6-luna",
  });
});

it("preserves a live-only model until its provider catalog arrives", () => {
  saveLastModelChoice("codex", "codex:gpt-5.6-luna");
  const choice = initialQuickChoice();
  expect(resolveQuickModel(choice)).toBeNull();
  setHarnessModels("codex", [
    { id: "codex:other", name: "Another model", harness: "codex" },
    { id: "codex:gpt-5.6-luna", name: "GPT-5.6-Luna", harness: "codex" },
  ]);
  expect(resolveQuickModel(choice)?.id).toBe("codex:gpt-5.6-luna");
  expect(initialQuickChoice()).toEqual(choice);
});

it("does not refresh a truncated cache or substitute the default while discovery runs", () => {
  const models = Array.from({ length: 601 }, (_, i) => ({
    harness: "codex" as const,
    id: `codex:model-${i}`,
    name: `Model ${i}`,
  }));
  const choice = { harness: "codex" as const, model: "codex:model-600" };
  saveCatalog("codex", models);
  hydrateCachedCatalogs();
  applyQuickCatalog(liveQuickCatalog());
  expect(loadCachedCatalogs().codex?.at).toBe(0);
  expect(resolveQuickModel(choice)).toBeNull();
  const removed = { harness: "codex" as const, model: "codex:removed" };
  expect(resolveQuickModel(removed)).toBeNull();

  applyQuickCatalog({ models: { codex: models }, availableHarnesses: ["codex"] });
  expect(resolveQuickModel(choice)?.id).toBe(choice.model);
  expect(resolveQuickModel(removed)?.id).toBe(defaultModelId("codex"));
  expect(loadCachedCatalogs().codex?.at).toBe(0);
});

it("keeps the workspace's discovery time when the panel receives a complete catalog", () => {
  saveCatalog("codex", [{ harness: "codex", id: "codex:one", name: "One" }], 123);
  hydrateCachedCatalogs();
  applyQuickCatalog(liveQuickCatalog());
  expect(loadCachedCatalogs().codex?.at).toBe(123);
});

it("uses an enabled provider while the configured default is hidden", () => {
  saveLastModelChoice("codex", "codex:gpt-5.6-luna");
  savePickerProviderVisible("codex", false);
  expect(initialQuickChoice()).toEqual({
    harness: "claude",
    model: defaultModelId("claude"),
  });
  // Falling back must not overwrite the user's configured default.
  expect(loadLastModelChoice()).toEqual({
    harness: "codex",
    model: "codex:gpt-5.6-luna",
  });
  savePickerProviderVisible("codex", true);
  expect(initialQuickChoice()).toEqual({
    harness: "codex",
    model: "codex:gpt-5.6-luna",
  });
});

it("follows the last used model, within the chosen project's rules", () => {
  saveLastModelChoice("cursor", "cursor:composer-2.5");
  saveLastUsedModel("codex", "codex:gpt-5.6-luna");
  expect(initialQuickChoice()).toEqual({
    harness: "codex",
    model: "codex:gpt-5.6-luna",
  });
  setProjectDefaultProvider("/repo/pinned", "claude", "claude:opus-5");
  expect(initialQuickChoice("/repo/pinned")).toEqual({
    harness: "claude",
    model: "claude:opus-5",
  });
  setProjectProviderHidden("/repo/no-codex", "codex", true);
  expect(initialQuickChoice("/repo/no-codex").harness).not.toBe("codex");
});

it("knows the agents added in the main window, which this one can't read itself", () => {
  const agent = { id: "acp-mine" as const, name: "Mine", command: "mine", args: [], env: [] };
  applyQuickCatalog({
    models: { "acp-mine": [{ id: "acp-mine:default", harness: "acp-mine", name: "Default" }] },
    availableHarnesses: ["acp-mine"],
    agents: [agent, { id: "claude", name: "Not one" }],
  });
  expect(addedAgents()).toEqual([agent]);
  expect(modelsFor("acp-mine")).toHaveLength(1);
  // An older main window sends no list: what is known stays.
  applyQuickCatalog({ models: {}, availableHarnesses: [] });
  expect(addedAgents()).toEqual([agent]);
  setAddedAgents([]);
});

it("doesn't send to another model when the OpenCode one is gone", () => {
  setHarnessModels("opencode", [{ harness: "opencode", id: "opencode:paid/first", name: "First" }]);
  expect(resolveQuickModel({ harness: "opencode", model: "opencode:rented/off" })).toBeNull();
  expect(resolveQuickModel({ harness: "opencode", model: "" })).toBeNull();
  expect(resolveQuickModel({ harness: "opencode", model: "opencode:paid/first" })?.id).toBe("opencode:paid/first");
});
