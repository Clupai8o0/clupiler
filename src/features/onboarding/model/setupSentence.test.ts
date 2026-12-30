import { expect, it } from "vitest";
import type { SetupAgent } from "./onboarding";
import { agentOrder, agentWord, buttonLabel, fill, setupChoices, setupWords } from "./setupSentence";

const login = (harness: SetupAgent["harness"], signIn: SetupAgent["signIn"], blocked = false) =>
  ({ harness, signIn, blocked, accountId: "default" });
const facts = {
  agents: [agentWord("claude", "Claude Code", login("claude", "in"), false, true)],
  folder: "demo", mac: true, permission: "prompt" as const, enabled: true, relay: false,
};

it("orders usable logins once, removes hidden agents and appends new ones", () => {
  const rows = [login("pi", "out"), login("omp", "unknown"), login("fx", "in"), login("devin", "unknown")];
  const order = agentOrder([], rows, ["grok", "cursor", "codex", "claude"], "devin");
  expect(order).toEqual(["devin", "fx", "omp", "pi", "claude", "codex", "cursor", "grok"]);
  expect(agentOrder(order, [login("pi", "in"), login("codex", "in"), login("hermes", "in")], ["fx"], "pi"))
    .toEqual(["fx", "pi", "codex", "hermes"]);
});

it.each([
  [undefined, .24, "Install"], [login("claude", "out"), .6, "Sign in"],
  [login("claude", "unknown"), .8, "Next"], [login("claude", "in"), 1, "Next"],
  [login("claude", "in", true), .36, "Next"],
] as const)("maps health to a fill and action (%o)", (row, amount, action) => {
  const word = agentWord("claude", "Claude Code", row, false, false);
  expect(fill[word.state]).toBe(amount);
  expect(buttonLabel(word, false)).toBe(action);
  expect(!!word.disabled).toBe(!!row?.blocked);
  expect(word.line).not.toContain("Mac");
});

it("requires both settings for alerts, and leaves refused alerts striped", () => {
  const alerts = (permission: "granted" | "denied" | "unsupported", enabled: boolean) =>
    setupWords({ ...facts, permission, enabled })[3][0];
  expect(alerts("granted", true).state).toBe("ready");
  expect(alerts("granted", false).action).toBe("Allow");
  for (const permission of ["denied", "unsupported"] as const) {
    expect(alerts(permission, true).state).toBe("ask");
    expect(buttonLabel(alerts(permission, true), true)).toBe("Done");
  }
});

it("reads the two phone kinds separately, with distinct fallbacks for no relay and no answer", () => {
  expect(setupWords(facts)[4][0]).toMatchObject({ disabled: true, line: "Checking if a phone can connect…" });
  expect(setupWords({ ...facts, phones: null })[4][0].action).toBe("Later");
  const phones = [{ name: "my IPAD" }];
  expect(setupWords({ ...facts, phones })[4].map(item => item.state)).toEqual(["ready", "ask", "ready"]);
  expect(setupWords({ ...facts, phones })[4][1].action).toBe("Set up");
  expect(setupWords({ ...facts, phones: [{ name: "Pixel" }], relay: true })[4].map(item => item.action))
    .toEqual(["Pair", undefined, undefined]);
});

it("applies passed choices on skip, never a prompt, and only opts into full access explicitly", () => {
  const all = setupWords(facts);
  const words = all.map(row => row[0]);
  expect(setupChoices(words, 0, true, false).harness).toBeUndefined();
  // At 2 the mode is on screen but nobody has pressed Next on it.
  expect(setupChoices(words, 2, true, false).runtimeMode).toBeUndefined();
  expect(setupChoices(words, 2, true, false).fullAccess).toBeUndefined();
  expect(setupChoices(words, 3, true, false)).toEqual({
    runtimeMode: "supervised", fullAccess: false, harness: "claude", prompt: undefined,
  });
  for (const mode of all[2]) {
    words[2] = mode;
    expect(setupChoices(words, 6, false, false).fullAccess).toBe(mode.mode === "full-access");
  }
});

it("only drafts for a usable agent in a folder and protects files", () => {
  const words = setupWords(facts).map(row => row[0]);
  expect(setupChoices(words, 6, false, true)).toMatchObject({ harness: undefined, prompt: undefined });
  for (const state of ["in", "unknown", "missing", "blocked", "out"] as const) {
    const result = setupChoices([{ ...words[0], state }, ...words.slice(1)], 6, false, false);
    expect(result.prompt).toBe(["in", "unknown"].includes(state) ? words[5].prompt : undefined);
  }
  const noFolder = setupWords({ ...facts, folder: null }).map(row => row[0]);
  expect(setupChoices(noFolder, 6, false, false)).toMatchObject({ fullAccess: undefined, prompt: undefined });
});
