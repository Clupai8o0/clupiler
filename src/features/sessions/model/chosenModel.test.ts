import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chosenModelId,
  dropHarnessModels,
  findModel,
  hydrateCachedCatalogs,
  isModelGone,
  keepModelSettings,
  loadLastUsedModel,
  loadRecentModelChoices,
  needsModelPick,
  resetHarnessModelOverlays,
  resolveModel,
  saveDefaultModel,
  saveLastModelChoice,
  saveLastUsedModel,
  saveRecentModelChoice,
  setHarnessModels,
  supportsExactModel,
} from "./models";
import { defaultModelRoleTable } from "../../orchestration/model/modelRoles";
import { chatTextModel } from "../../../integrations/harness/core/textHarness";
import { setHarnessAvailability } from "../../../integrations/harness/core/availabilityState";
import { newDefaultSession, newSession, type Block } from "./session";
import { MAX_MODELS, saveCatalog } from "./catalogCache";
import { setProjectDefaultModel } from "./projectProviders";

const model = (id: string) => ({ id: `opencode:${id}`, harness: "opencode" as const, name: id, nativeId: id });

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  });
  setHarnessModels("opencode", ["paid/first", "mine/recent", "mine/default", "mine/used", "mine/project"].map(model));
});
afterEach(() => {
  resetHarnessModelOverlays();
  vi.unstubAllGlobals();
});

it("never falls back to the list when nothing was picked", () => {
  saveLastUsedModel("codex", "codex:gpt-5.4");
  expect(chosenModelId("opencode", "/repo")).toBeUndefined();
});

it("prefers the project's model, then the last one picked and the default", () => {
  saveRecentModelChoice("opencode", "opencode:mine/recent");
  // Sending adds to the recent ones, also with a model the app filled in.
  expect(chosenModelId("opencode", "/repo")).toBeUndefined();
  saveDefaultModel("opencode", "opencode:mine/default");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/default");
  saveLastUsedModel("opencode", "opencode:mine/used");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/used");
  setProjectDefaultModel("/repo", "opencode", "opencode:mine/project");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/project");
});

it("passes over a pick that is gone, and stays empty when all are", () => {
  saveLastUsedModel("opencode", "opencode:clupiler-runpod/off-now");
  expect(chosenModelId("opencode", "/repo")).toBeUndefined();
  saveDefaultModel("opencode", "opencode:mine/default");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/default");
});

it("hands over a chat's model only when a message was sent with it", () => {
  const chat = (model: string, ...sent: string[]) => ({
    harness: "opencode" as const,
    model,
    blocks: sent.map((id) =>
      ({ id, role: "user", text: "hi", turnModel: { harness: "opencode", id, name: id } }) as Block),
  });
  const mine = "opencode:mine/used";
  expect(chatTextModel(undefined)).toBeUndefined();
  expect(chatTextModel(chat("opencode:paid/first"))).toBeUndefined();
  // The chat's own model went, and the app put the first listed one in its place.
  expect(chatTextModel(chat("opencode:paid/first", mine))).toBeUndefined();
  expect(chatTextModel(chat(mine, mine))).toBe(mine);
  // A turn the app wrote itself is no pick.
  const own = chat(mine, mine);
  own.blocks[0].internal = true;
  expect(chatTextModel(own)).toBeUndefined();
  // Without one, the project's own setting, also when the text is for a worktree.
  setHarnessAvailability("opencode", true);
  setProjectDefaultModel("/repo", "opencode", "opencode:mine/project");
  expect(chatTextModel(chat("opencode:paid/first"), "/repo")).toBe("opencode:mine/project");
  expect(chatTextModel(chat(mine, mine), "/repo")).toBe(mine);
});

it("doesn't count a model the app filled in as picked, until the user picks it", () => {
  saveLastUsedModel("opencode", "opencode:paid/first", false);
  expect(loadLastUsedModel()).toMatchObject({ harness: "opencode", model: "opencode:paid/first" });
  expect(chosenModelId("opencode", "/repo")).toBeUndefined();
  // Older versions saved both kinds alike, so those don't count either.
  localStorage.setItem("monocode.lastUsedModel", JSON.stringify({ harness: "opencode", model: "opencode:paid/first" }));
  expect(chosenModelId("opencode", "/repo")).toBeUndefined();
  saveLastUsedModel("opencode", "opencode:paid/first");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:paid/first");
});

it("keeps a pick beyond a list that was cut short at startup", () => {
  setProjectDefaultModel("/repo", "opencode", "opencode:mine/late");
  saveDefaultModel("opencode", "opencode:mine/default");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/default");
  const long = [...Array.from({ length: MAX_MODELS }, (_, i) => model(`many/${i}`)), model("mine/late")];
  saveCatalog("opencode", long);
  resetHarnessModelOverlays();
  hydrateCachedCatalogs();
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/late");
});

it("keeps a chat on its model and settings when that model has gone", () => {
  const gone = "opencode:clupiler-runpod/org/off-now";
  const kept = resolveModel("opencode", gone);
  expect(kept).toMatchObject({ id: gone, name: "off-now", nativeId: "clupiler-runpod/org/off-now" });
  expect(supportsExactModel("opencode", gone)).toBe(false);
  expect(keepModelSettings(kept, { variant: "high" })).toEqual({ variant: "high" });
  // Written without the agent's name, also with a colon in the model's own.
  expect(resolveModel("opencode", "local/Qwen:free")).toMatchObject({ id: "opencode:local/Qwen:free", nativeId: "local/Qwen:free" });
  expect(resolveModel("opencode", "mine/used").id).toBe("opencode:mine/used");
  setHarnessModels("opencode", [model("paid/other")]);
  expect(resolveModel("opencode", "local/custom:paid/other").id).toBe("opencode:local/custom:paid/other");
  // A longer name that starts the same is still another model.
  expect(resolveModel("opencode", "opencode:mine/def").id).toBe("opencode:mine/def");
});

it("doesn't call a model gone after a provider left a list that was cut short", () => {
  const long = [model("lab/one"), ...Array.from({ length: MAX_MODELS }, (_, i) => model(`many/${i}`)), model("mine/late")];
  saveCatalog("opencode", long);
  resetHarnessModelOverlays();
  hydrateCachedCatalogs();
  dropHarnessModels("opencode", (item) => item.id.startsWith("opencode:lab/"));
  expect(findModel("opencode:lab/one")).toBeUndefined();
  expect(isModelGone("opencode", "opencode:mine/late")).toBe(false);
  // The whole list, read again, can tell.
  setHarnessModels("opencode", long);
  dropHarnessModels("opencode", (item) => item.id.startsWith("opencode:many/"));
  expect(isModelGone("opencode", "opencode:mine/late")).toBe(false);
  expect(isModelGone("opencode", "opencode:many/3")).toBe(true);
});

it("leaves a new OpenCode chat without a model until the user picks one", () => {
  setHarnessAvailability("opencode", true);
  saveLastUsedModel("opencode", "opencode:paid/first", false);
  const blank = newDefaultSession("/repo");
  expect(blank).toMatchObject({ harness: "opencode", model: "" });
  expect(resolveModel("opencode", blank.model).name).toBe("Pick a model");
  expect(needsModelPick("opencode", blank.model)).toBe(true);
  expect(newSession("opencode", "/repo").model).toBe("");
  // The name the app used before it had read a list is no pick either.
  expect(resolveModel("opencode", "opencode:glm-5").id).toBe("");
  saveRecentModelChoice("opencode", "");
  expect(loadRecentModelChoices()).toEqual([]);
  // OpenCode stays the agent for new chats, also with no model yet.
  saveLastUsedModel("opencode", "", false);
  expect(newDefaultSession("/repo")).toMatchObject({ harness: "opencode", model: "" });

  saveLastUsedModel("opencode", "opencode:mine/used");
  expect(newDefaultSession("/repo").model).toBe("opencode:mine/used");
  expect(newSession("opencode", "/repo", blank.model).model).toBe("opencode:mine/used");
  saveLastModelChoice("opencode", "opencode:mine/default");
  localStorage.setItem("monocode.newChatModel", "default");
  expect(newDefaultSession("/repo").model).toBe("opencode:mine/default");
  expect(needsModelPick("opencode", "opencode:mine/default")).toBe(false);
});

it("gives OpenCode an automatic role only with the model that was picked", () => {
  const installed = [
    { harness: "opencode" as const, models: [{ id: "opencode:paid/first" }, { id: "opencode:mine/project" }] },
    { harness: "grok" as const, models: [{ id: "grok:one" }] },
  ];
  const models = (cwd?: string) => defaultModelRoleTable(installed, cwd).backend.map(({ model }) => model);
  expect(models("/repo")).toEqual(["grok:one"]);
  setProjectDefaultModel("/repo", "opencode", "opencode:mine/project");
  expect(models("/repo")).toEqual(["opencode:mine/project", "grok:one"]);
  expect(models("/other")).toEqual(["grok:one"]);
});

it("fills in a saved pick for an empty OpenCode model only, never for another agent", () => {
  saveDefaultModel("opencode", "opencode:mine/default");
  expect(newSession("opencode", "/repo", "").model).toBe("opencode:mine/default");
  const saved = "codex:test-saved";
  setHarnessModels("codex", ["codex:test-first", saved].map((id) => ({ id, harness: "codex" as const, name: id })));
  const plain = newSession("codex", "/repo", "").model;
  expect(plain).not.toBe(saved);
  saveDefaultModel("codex", saved);
  expect(newSession("codex", "/repo", "").model).toBe(plain);
});
