import { afterEach, expect, it, vi } from "vitest";
import { setAddedAgents } from "../../sessions/model/addedAgents";
import { applyHarnessModels, resetHarnessModelOverlays } from "../../sessions/model/models";
import { newSession } from "../../sessions/model/session";
import { mobileModels } from "./mobileWorkspace";

vi.mock("../../../integrations/harness/core/availability", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isHarnessAvailable: () => true,
}));

afterEach(() => {
  setAddedAgents([]);
  resetHarnessModelOverlays();
});

it("shows added agents only to a phone that says it knows them", async () => {
  setAddedAgents([{ id: "acp-paper", name: "Paper", command: "paper", args: [], env: [] }]);
  applyHarnessModels("acp-paper", [{ id: "acp-paper:default", harness: "acp-paper", name: "Default" }]);
  const chat = { ...newSession("claude", "/repo"), id: "chat" };
  const old = await mobileModels({ conversationId: "chat" }, [chat]);
  expect(JSON.stringify(old)).not.toContain("acp-paper");
  const now = await mobileModels({ conversationId: "chat", addedAgents: true }, [chat]);
  expect(JSON.stringify(now)).toContain("acp-paper:default");
});
