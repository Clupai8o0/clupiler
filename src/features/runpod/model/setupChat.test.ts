import { expect, it } from "vitest";
import { setupPrompt } from "./setupChat";

it("opens the app's actions to the chat and asks the way the agent can", () => {
  for (const cards of [true, false]) {
    const prompt = setupPrompt(cards);
    expect(prompt.startsWith("/operator ")).toBe(true);
    expect(prompt).toContain("runpod.propose");
    expect(prompt).toContain("runpod.start");
    expect(prompt).toContain("I click Start here");
    expect(prompt).toContain("runpod.stop");
    expect(prompt).toContain("runpod.bill");
    expect(prompt.includes("- [ ]")).toBe(!cards);
  }
});

it("puts the user's own lines just after the operator command and asks only for gaps", () => {
  const prompt = setupPrompt(true, { need: "  Review code.\nTwo hours at most.  ", temporary: true });
  expect(prompt.split("\n").slice(0, 4)).toEqual([
    expect.stringMatching(/^\/operator /), "What I need it for:", "Review code.", "Two hours at most.",
  ]);
  expect(prompt).toContain("Only ask what I left open");
  expect(prompt).toContain("I want a temporary run");
  expect(prompt).toContain("nothing kept");
  expect(prompt).not.toContain("Ask me whether to keep");
});

it("trims before cutting the need at 2000 characters and keeps the instructions", () => {
  const need = "a".repeat(2000);
  const prompt = setupPrompt(false, { need: `   ${need} cut here`, temporary: false });
  expect(prompt).toContain(`What I need it for:\n${need}\n`);
  expect(prompt).not.toContain("cut here");
  expect(prompt).toContain("I want to keep the model on storage for later");
  expect(prompt).not.toContain("Ask me whether to keep");
  expect(prompt).toContain("runpod.propose");
});

it("asks whether to keep the model when undecided and skips an empty need", () => {
  const prompt = setupPrompt(false, { need: "  \n  " });
  expect(prompt).toEqual(setupPrompt(false));
  expect(prompt).not.toContain("What I need it for:");
  expect(prompt).toContain("Ask me whether to keep");
});

it("keeps a whole character at the cut", () => {
  const need = "a".repeat(1999) + "🧪";
  expect(setupPrompt(true, { need: need + "!" })).toContain(`\n${need}\n`);
});
