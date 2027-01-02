import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  chosenModelId,
  resetHarnessModelOverlays,
  saveDefaultModel,
  saveLastUsedModel,
  saveRecentModelChoice,
  setHarnessModels,
} from "./models";
import { chatTextModel } from "../../../integrations/harness/core/textHarness";
import type { Block } from "./session";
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

it("prefers the project's model, then the last used, the default and a recent one", () => {
  saveRecentModelChoice("opencode", "opencode:mine/recent");
  expect(chosenModelId("opencode", "/repo")).toBe("opencode:mine/recent");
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
  const sent = (id: string) =>
    ({ id: "1", role: "user", text: "hi", turnModel: { harness: "opencode", id, name: id } }) as Block;
  const mine = "opencode:mine/used";
  expect(chatTextModel(undefined)).toBeUndefined();
  expect(chatTextModel({ model: "opencode:paid/first", blocks: [] })).toBeUndefined();
  // The chat's own model went, and the app put the first listed one in its place.
  expect(chatTextModel({ model: "opencode:paid/first", blocks: [sent(mine)] })).toBeUndefined();
  expect(chatTextModel({ model: mine, blocks: [sent(mine)] })).toBe(mine);
});
