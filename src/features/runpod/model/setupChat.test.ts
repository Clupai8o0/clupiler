import { expect, it } from "vitest";
import { setupPrompt } from "./setupChat";

it("opens the app's actions to the chat and asks the way the agent can", () => {
  for (const cards of [true, false]) {
    const prompt = setupPrompt(cards);
    expect(prompt.startsWith("/operator ")).toBe(true);
    expect(prompt).toContain("runpod.propose");
    expect(prompt.includes("- [ ]")).toBe(!cards);
  }
});
